# Playback clock verification and the Rust 1.100 WASM decision

Keep time, clip placement, commands, and playback scheduling in JavaScript; browser clocks and output sample boundaries govern sync. The best optional Rust 1.100 WebAssembly target is the **worker that builds large waveform tiles**, which reduces millions of independent samples per tile.

## What the playback probe measures

The runner builds an H.264 fixture with FFmpeg: the top half flashes each integer second; ten bottom cells encode the source frame number. Audio buffers encode take and source second in PCM. An AudioWorklet inspects rendered samples pre-output, detects source changes and pulse onsets, and outputs silence—exercising real decoding, buffering, rendering, and scheduling without audible noise.

The worklet maps each absolute sample number to the performance clock via the audio output timestamp. A video callback reads the frame's decoded pixels and presentation metadata. Offset is **audio onset minus video flash time** in ms (positive = late audio), timestamping the first sample of a stable four-sample run to reject resampling transients. Foreground tests use a 30 fps reference (33.33 ms one-frame budget). [Video frame callback fields](https://wicg.github.io/video-rvfc/) · [Web Audio output timestamp](https://www.w3.org/TR/2021/REC-webaudio-20210617/#dom-audiocontext-getoutputtimestamp)

Each flash lasts three frames, so an observed second or third white frame can recover a missed onset from its frame number. The short probe accepts a neighbor only if both frame IDs agree on the same flash; the continuous probe requires exact frame IDs and counts missing pairs. WebKit on this machine reported expected display timestamps from a different time origin, so the probe used callback arrival and counted those frames separately. Measurements stop at the browser output graph and estimated presentation time; display, speaker, and wireless latency require external capture.

## Editing and transport checks

- **Mid-clip seek.** Clip 2 starts at project second 12 with a 1 s source offset. Seeking to 14.2 enters source second 3; the first full pulse at project second 15 must report source second 4.
- **Split and take replacement.** Split at 14, give the right half a take starting at the split, and check tag and source second at the worklet during playback. Restore the prior placement snapshot, then seek backward. Covers schedule replacement/restoration only; general command history is a separate milestone.
- **Seek races.** Burst 100 seeks and require one final arrival. While paused, alternate 100 acknowledged seeks between two clips, checking element position before each arrival. Decode source tags across transitions and check for stale or mixed sources after a 200 ms drain allowance.
- **Starvation.** Serve only the first 4 s via Media Source Extensions. Wait for a native buffering event (no synthetic waiting), verify audio silence, append remaining fragments, and check post-resume flashes.
- **Sample boundaries.** Render impulses before, on, and after a split via `OfflineAudioContext` at 44.1 and 48 kHz, plus a cut offset by 1 source sample. Assert exact amplitudes and zero extra nonzero samples. Pure-JS tests cover exact fractional-frame conversion and partition 30 minutes of 30000/1001 fps into audio sample intervals.
- **Negative control.** Insert a 100 ms `DelayNode` downstream of the scheduler; the one-frame check must fail with an offset matching the injected delay.

### Boundary faults found during verification

1. At 48 kHz, relative-duration scheduling could double-play the split sample: expected impulse amplitudes 0.25, 0.5, 0.75; middle measured 1.0. Fix: compute absolute start/stop on the shared output sample grid with an explicit stop time.
2. Adjacent clips could project their shared boundary from different clock observations. A 90 s run (new clip every 10 s) hit 7 unpaired pulses and 1 missing pair. Reusing the prior clip's projection at the seam produced 90/90 pairs and 0 unpaired pulses. A fake-clock regression exercises a 10 ms observation shift.
3. Reusing one full projection across chained clips preserved seams but drifted under ±100 ppm clock skew. Fix: keep the shared start sample, project the far edge from the latest observation, and spread the adjustment across the clip (capped at 0.1% of duration). Simulated 30-minute runs kept seams contiguous with <2 ms phase error. Applies a small playback-rate adjustment at clip boundaries across 10 s audio clips under one continuous video; a single uninterrupted long audio source needs its own drift policy.

The continuous test plays one muxed video at 1× while reusing a 10 s source buffer across adjacent placements. Frame identity combines the encoded cycle and continuous PTS. Each second needs one matching pulse with the right source index within ±0.5 s of its flash; duplicates and missing frames count against coverage. Reports list first/last-minute mean signed offsets, absolute p95, max, and coverage.

### Browser measurements

Apple M1, macOS 26.5.2, FFmpeg 9.0.2. Each engine rendered 4 offline split fixtures (zero sample error), superseded 99/100 simultaneous seeks, acknowledged 100 individual seeks, and passed take switch, undo, backward seek, and real stall checks. Each p95 covers 9 matched pairs (nearest-rank p95 = max absolute offset).

| Engine                      | Pairs | Absolute p95 | Video timing                 |
| --------------------------- | ----: | -----------: | ---------------------------- |
| Google Chrome 157.0.8103.79 |   9/9 |      0.22 ms | Frame presentation timestamp |
| Playwright WebKit 27.2      |   9/9 |      0.67 ms | Callback-arrival estimate    |
| Playwright Firefox 157.0    |   9/9 |     13.18 ms | Frame presentation timestamp |

The 100 ms negative control hit 105.38 ms p95 and failed the one-frame check. Per-pair offsets, pixel/PTS disagreements, inferred start frames, and fallback counts: [raw results](measurements/clock-and-wasm.json). Firefox's canvas occasionally returned the neighboring decoded frame; missing flashes remain visible as failed short-run measurements.

### Thirty-minute continuous playback

Google Chrome 157.0.8103.79, 30 fps, 48 kHz, Apple M1. Real wall-clock playback in separate headless instances.

| Implementation                         | Matched pairs | Unpaired audio pulses | Absolute p95 | Absolute max | Mean signed offset, first / last minute |
| -------------------------------------- | ------------: | --------------------: | -----------: | -----------: | --------------------------------------: |
| Independent clock projections at seams |   1,791/1,800 |                   135 |      5.63 ms |     43.34 ms |                        +0.83 / -0.22 ms |
| Shared sample with phase correction    |   1,800/1,800 |                     0 |      6.29 ms |     33.46 ms |                        -0.12 / +0.35 ms |

Independent projections failed signal integrity despite a sub-frame paired p95. The final run matched all 1,800 signals, passed the 33.33 ms p95 budget (max 33.46 ms, just over one frame), and shifted mean offset by 0.47 ms from first to last minute. It also filters short resampling transients; the 90 s regression above isolates the seam fix under the original detector. [Full run records](measurements/clock-and-wasm.json)

### Captured output

`node experiments/sync/captured.mjs 1800` measures 30-minute playback past the browser boundary. Chrome runs in a background window (no focus stolen), playing pulses to a silent loopback device. A native helper captures the window via ScreenCaptureKit (display host timestamps) and loopback audio via IOProc (first-sample host timestamps), decoding flash/frame ID from pixels and take/source second from samples. The page logs the same pairs at the audio graph. Chrome's macOS clock matches the host clock, putting both paths on one clock to split the captured offset.

Apple M2 Pro (Mac14,9), macOS 26.6.2, Google Chrome 158.0.8127.37, LG UltraFine 5K over Thunderbolt (60 Hz), BlackHole 2ch at 16 kHz (0 reported latency, 512-frame buffer), load ~3:

| Measured at                      | Matched pairs | Absolute p95 | Absolute max | Mean signed offset, first / last minute | Drift          |
| -------------------------------- | ------------: | -----------: | -----------: | --------------------------------------: | -------------- |
| Display and device (captured)    |   1,795/1,800 |      8.71 ms |     22.39 ms |                       +10.55 / +4.97 ms | −0.03 ms / min |
| Audio graph and expected display |   1,800/1,800 |      1.72 ms |     16.42 ms |                        +4.82 / +0.11 ms |                |

- **Within one frame.** Captured p95 is one quarter of the 33.33 ms budget, with no drift over 30 minutes.
- **Breakdown.** Device pulses played within 0.24 ms of the graph's output timestamp (median −0.09 ms). The window server displayed flashes a median 5.5 ms before Chrome's expected display time (−13.8 to +14.5 ms). Both terms sit inside one refresh.
- **Missing pairs.** Seconds 1,260–1,264 went missing only in window capture; the graph paired all five with zero rejected pulses.
- **First minute.** Both paths start ~5 ms late and settle within minute one—playback behavior, not capture.
- **Negative control.** `--delay 0.1` adds 100 ms before both outputs. A 60 s run measured +105.39 ms mean, 109.62 ms p95, and failed the one-frame check.

Display timestamps reflect the window server (pre-panel processing); device timestamps reflect loopback (pre-DAC/speaker). Wired devices report latency via `outputLatency`, which the engine schedules against. Measuring transducers with a camera and microphone needs a quiet room and keyboard focus. [Captured runs](measurements/av-capture.json)

## Where WASM helps

| Work                                            | Decision                               | Reason                                                                                                                                                   |
| ----------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport, native seek completion and buffering | JavaScript                             | Video callbacks, Web Audio scheduling, and invalidation run against browser APIs. Fixing two clock and sample-boundary faults directly changed output.   |
| Placement, clip edits, take choice and history  | JavaScript                             | Small operations over IDs and objects; per-position WASM calls add overhead in the scalar fixture. Full command stack/history sat outside the benchmark. |
| Time conversion                                 | JavaScript with exact integer fallback | Common rates hit the integer fast path; large microsecond PTS benefit from native integers. Consider bulk import only if traces show it dominating.      |
| Large PCM waveform tiles                        | Optional Rust 1.100 SIMD worker kernel | One call handles a contiguous batch. Checks all min/max pairs; times transfer, copies, and dispatch separately. Keep JS for small tiles and fallback.    |
| GPU drawing and audio DSP                       | Keep their existing boundaries         | Peak reduction only; excludes shaders, decoding, and real-time worklet DSP.                                                                              |

Built with Rust 1.100.0 (`wasm32-unknown-unknown`, `opt-level=3`, explicit 128-bit SIMD). The JS binding passes finite Float32 PCM and valid integer positions inside the project range, checking 100,000 conversions per fixture and every peak value against JS. Probes are experimental; core has no WASM dependency. [Rust WASM target](https://doc.rust-lang.org/rustc/platform-support/wasm32-unknown-unknown.html) · [WebAssembly design goals](https://webassembly.org/docs/high-level-goals/)

Scalar benchmarks run 100,000 deterministic positions across mixed audio/fractional-frame rates and late microsecond PTS (intermediate products exceed JS safe integers). Peak benchmarks reduce 1,048,576 Float32 samples in 256-sample buckets to 8,192 min/max values, comparing JS, scalar Rust/WASM, SIMD, and SIMD with linear-memory copies.

Each kernel runs 8 warmup rounds, rotated case order, and 31 timed rounds of 8 calls (median and p95 per call). Worker tests time page-to-worker round trips for 4,096 and 1,048,576 samples with transferred, reused buffers in alternating JS/SIMD order, checking outputs after each batch (32 small or 8 large trips). Timings include linear-memory copies; startup is separate. Browser timers may quantize small values.

## Measured kernel and worker costs

Apple M1, macOS 26.5.2, Node 26.13.1, Rust 1.100.0, Playwright 1.64.1. Warm median ms per workload (run locally alongside playback probes). Full p95, worker startup, build size, browser versions, and Node results: [recorded measurements](measurements/clock-and-wasm.json).

| Operation                                                            |    Chrome 157 |   WebKit 27.2 |   Firefox 157 |
| -------------------------------------------------------------------- | ------------: | ------------: | ------------: |
| 100,000 scalar source positions (JS / WASM)                          | 0.588 / 0.988 | 0.125 / 0.625 | 0.625 / 0.875 |
| 100,000 mixed native time conversions (JS / WASM)                    | 1.162 / 3.362 | 2.875 / 2.625 | 2.750 / 3.375 |
| 100,000 late microsecond PTS conversions (JS / WASM)                 | 7.650 / 3.400 | 8.375 / 2.625 | 4.625 / 3.000 |
| 1,048,576 PCM samples, SIMD with input and output copies (JS / WASM) | 1.287 / 0.400 | 1.625 / 0.375 | 2.250 / 0.375 |
| 4,096 samples, full worker round trip (JS / WASM SIMD)               | 0.034 / 0.031 | 0.062 / 0.062 | 0.031 / 0.031 |
| 1,048,576 samples, full worker round trip (JS / WASM SIMD)           | 1.412 / 0.588 | 1.625 / 0.500 | 2.000 / 0.375 |

For 4 MiB buffers, worker round-trip medians dropped 2.4× (Chrome), 3.25× (WebKit), and 5.33× (Firefox). At 4,096 samples, medians stayed within 0.004 ms—supporting a lazy, optional worker module for large batches. Scalar Rust peak reduction took 1.35 ms in Chrome vs. 1.29 ms for JS, so explicit SIMD drove the speedup. Stripped module size: 2,900 bytes.

JS won clip lookups in all three engines. Rust `i128` beat JS `BigInt` for late microsecond timestamps, though Chrome's widest gap is ~43 ns/conversion. Measure packing cost on representative files before moving imports to WASM.

## The shipping kernel

`packages/media/wasm/peaks.rs` reduces arbitrary bucket sizes (including trailing partial buckets) and builds six waveform tile levels per call with zero imports and zero allocations. The JS binding validates lengths, writes to module memory, and refreshes views after growth. Pairs hold finite min/max; NaN and infinities are ignored, empty buckets yield `+∞`/`−∞`, and `−0` becomes `0`. `packages/media/src/peaks.ts` matches these rules bit for bit regardless of traversal order.

- **Bytes.** `npm run wasm:build` compiles with Rust 1.100.0 (`opt-level=3`, 1 codegen unit, `simd128`, remapped repo path) to `packages/media/src/peaks-wasm.ts` with SHA-256. `npm run wasm:check` rebuilds and fails on byte mismatch (run in CI).
- **Tiles.** The finest level reduces four 16-sample buckets at once and transposes lanes in one step, skipping finite tests: `pmin(extreme, sample)` keeps `extreme` on NaN, so only `−∞` reaches min and `+∞` reaches max—groups hitting either re-reduce without them. Coarser levels fold two pairs per SIMD step (tiles hold no NaN or `−0`). Exported `reduce` and `fold` handle arbitrary inputs on the general path.
- **Parity.** `packages/media/test/peaks.test.ts` checks JS and WASM bit for bit against direct reduction over seeded PCM (NaN, infinities, `±0`, denormals, bucket sizes 1–4,096, partial lengths). Covers folding four pairs vs. coarser reduction, finite/NaN/lone-infinity/all-special/every-tail tiles, and rejecting invalid lengths before touching memory.
- **Browsers.** `npm run bench:peaks` verifies bit-exact parity across 3.2 million values in Chrome, Firefox, and WebKit, then times `kernel.tiles` in-page and worker round trips. `--baseline <rev>` compares the committed module at `<rev>`; `--write` updates [`measurements/peaks.json`](measurements/peaks.json). Chrome 157, Apple M1, 1,048,576 samples: 0.21 ms kernel / 0.34 ms round trip (vs. 0.48 / 0.60 ms previously).

## Reproduce

Requires Node 22+, npm, FFmpeg with `libx264`, Google Chrome, and `rustup`. Browser probes default to installed Chrome (or select Playwright Chromium, Firefox, WebKit). Generated media and WASM binaries live in temp directories.

```sh
npm ci
npm test
npm run verify:sync
npm run verify:sync -- chrome --control
npm run verify:sync -- chrome 1800

npx playwright install firefox webkit
npm run verify:sync -- firefox
npm run verify:sync -- webkit

rustup toolchain install 1.100.0 --profile minimal
rustup target add --toolchain 1.100.0 wasm32-unknown-unknown
npm run wasm:check
npm run bench:wasm
npm run bench:wasm -- firefox
npm run bench:wasm -- webkit
npm run build
npm run bench:peaks
```

Sync runners fail on incomplete or out-of-budget short probes, missed seek/sample assertions, or continuous runs below 99% coverage or over p95 budget. Negative controls pass when injected delay is detected. Benchmarks fail on algorithm disagreement.
