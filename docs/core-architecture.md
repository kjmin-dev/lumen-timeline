# Core implementation architecture

Implementation contract for Lumen Timeline v1. One editor owns project state, history, selection, and transport. Core, media, and timeline are strict TypeScript compiled by tsrs ([TypeScript core plan](plans/typescript-core.md)). Runs in Node, attaches to existing players, or drives multiple views. Browser adapters own playback and drawing resources; optional Rust 1.100.0 WASM reduces large PCM buffers to waveform peaks.

Editing semantics (trim, split, move, takes): [product design](design.md). Release gates: [roadmap](../ROADMAP.md). Contracts apply across all packages; internal filenames and data structures may evolve behind them.

## Package and runtime boundaries

Arrows denote imports. Hosts inject player, asset resolver, and storage into the editor, so core calls a media driver without importing browser packages.

```mermaid
flowchart TB
  App["Host application"] --> Core["@lumen-timeline/core"]
  App --> Media["@lumen-timeline/media"]
  App --> Bindings["React / Svelte / SolidJS / Vue"]
  App --> View["@lumen-timeline/timeline"]
  Bindings --> View
  Bindings --> Core
  Media --> Core
  View --> Core
  Media --> Peaks["Asset worker / peak provider"]
  Peaks -. optional .-> Wasm["Rust 1.100.0 SIMD"]
```

| Owner                            | Responsibilities and lifetime                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core (editor's owning JS thread) | Time conversion, immutable revisions, commands, history, track interval indexes, session, transport state, pure playback planning. One per session.       |
| Media (browser main thread)      | Clock observation, media resolution, plan execution, Web Audio node lifecycle and mixing. One driver per editor; host owns supplied media elements.       |
| Media asset worker               | Build/cache waveform tiles with transferable typed arrays and cancellation. Exposed to view via a tile provider.                                          |
| Timeline (browser main thread)   | Mount into element; compute visible layout/hit regions; render via WebGL2, opt-in WebGPU, or Canvas 2D. Each mount owns DOM, subscriptions, and GPU/draw. |
| Framework wrappers               | Mount shared timeline after client mount, forward options, bridge field selectors. Each has its own framework peer.                                       |
| Host and domain plugins          | Files, credentials, persistence, jobs, domain semantics (script text, speaker, review state). Contribute validated operations and UI slots.               |

Dependency tests import core in Node with no DOM, audio device, GPU, worker, or WASM loader. A timeline and minimap can share one editor; disposing either releases only its own resources. Disposing the editor rejects pending transport requests, cancels work, detaches the driver, and ends subscriptions.

### Headless module interfaces

| Module               | Input                                                     | Output or effect                                                                                                                |
| -------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Time                 | Safe integer, rational rate, explicit source/project unit | Tick, sample index, or frame boundary; range errors flag invalid rates or unrepresentable results.                              |
| Document and history | Versioned JSON on load, or validated command on revision  | Immutable snapshot, forward/inverse patches, changed IDs. History owns cursor; public snapshots remain safe across later edits. |
| Queries and planner  | Snapshot and track/time range                             | Ordered overlapping clips or audible spans for one revision. Shares the document interval index with view and planner.          |
| Transport            | Playback intent and timestamped observations              | State snapshot, monotonic generation, requested/presented ticks, frame subscriptions. Injected driver performs device I/O.      |
| Editor               | Project, optional media driver, plugins                   | Owns modules; exposes dispatch, history, session, selectors, transport, and disposal.                                           |

Successful `dispatch(command)` emits committed revision, affected IDs, and track intervals in project ticks; inverse patches enter history. Rejected dispatches return a typed reason and leave revision unchanged. Playback spans carry source units and rate to the scheduler boundary; workers receive PCM and tile keys. Thus the planner runs on a fake clock and the GPU view renders saved snapshots.

## Document, commands and subscriptions

The project document is the sole durable source of editing data. Clips store placement, content offset, candidate take IDs, and active take ID; takes reference asset, stream, and source position in project ticks. Host stream catalogs supply asset version and available samples. Clips share takes by ID (e.g., split halves); unreferenced takes remain until pruned. Session selection and audible clip IDs are independent—playing an unselected line leaves selection and text focus intact.

| Change                          | Write path                       | Subscribers                                                                 |
| ------------------------------- | -------------------------------- | --------------------------------------------------------------------------- |
| Edit, undo, or redo             | Synchronous document transaction | Project selectors, affected interval indexes, playback planner, persistence |
| Select, zoom, or preview a drag | Ephemeral session update         | Selectors for that selection, viewport, or preview                          |
| Frame arrival or playback stall | Transport observation            | Playhead/time display (frame channel); state controls (state transitions)   |

Commit protocol:

1. Read current document and resolve stable IDs. Validate bounds, track locks, and overlap policy. Run deterministic plugin validation and split rules on the candidate change.
2. Produce forward/inverse patches, created IDs, and **old and new** track/time intervals. Rejections return target and reason with no publication.
3. Commit candidate document and affected indexes together. Increment revision once, record if selected, and publish coherently. Drags preview via this validation and commit once on release.
4. Undo applies the inverse in a new revision; redo reuses recorded IDs and patches. Recorded edits after undo clear redo; ignored transactions preserve both stacks. Replay maps stable IDs and checks owned fields against the current document. Restore or migration validates a copy before replacing live state. [Selective history contract](selective-history.md)

Inspectors subscribe to stable snapshots of displayed fields (e.g., selected clip ID, active take ID); unchanged selections reuse snapshot identity. Transport frames carry no revision or history entry. Plugin network work runs outside transactions; returned takes carry target clip ID, line revision, and content offset for revalidation before insert. Preserve unknown plugin payloads on save and disable splits when a missing plugin owns split semantics.

Persist immutable snapshots with the storage adapter's last acknowledged revision. Edits during save stay pending for the next write; compare-and-swap conflicts return to the host. Keep storage version separate from undo cursor and transport generation.

## Time and the playback plan

Integer project ticks at 282,240,000 Hz, half-open intervals throughout. Source PTS, rational frame rates, and audio sample indices keep native units. Use exact integer fast paths for common rates and `BigInt` intermediates when products exceed safe integers. Round absolute source boundaries to nearest native unit (ties away from zero); both split halves share the converted edge. Browser seconds appear only at adapter boundaries.

The pure planner maps one revision, track mix, and interval to audible spans (clip, active take, asset version, stream, project interval, source interval, gain route), intersecting the query with clip and take's available source range. Realtime queries a short future window including in-progress clips; exporters query the full revision with the same mapping.

Example: clip at **12 s**, content offset **1 s**, take origin 0 → seek to **14.2 s** plays source **3.2 s**. Split at 14 s → right clip offset 3 s. Switch right half to a fresh recording with origin −3 s → same seek plays source 0.2 s. Undo restores original take and 3.2 s offset while other tracks keep playing.

Three identifiers determine whether a result still applies:

| Identifier                   | Changes on                                                                             | Invalidates                                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Document revision            | Accepted edit, undo, redo, or document replacement                                     | Selectors and affected render/playback spans. Moves invalidate old and new intervals; unrelated text edits can leave audio intact. |
| Transport generation         | Discontinuity (seek, loop wrap, stall recovery, clock replacement, output-rate change) | Frame callbacks, pending starts, and shared output boundaries from the old clock anchor.                                           |
| Asset ID and content version | Source replacement                                                                     | PCM and peak tiles for replaced source; stale worker replies cannot populate the new version's cache.                              |

Each scheduled voice carries an identity in the current plan. Local edits cancel stale work for changed voices and check that identity before attaching async buffers, avoiding unnecessary interruption to unaffected tracks.

## Transport and audio scheduling

One device drives project time: video element (reference-video mode), audio output clock (audio-only), or external player adapter (position, observation time, speed, state, capabilities). Coarse external clocks drive playhead and markers; enable synchronized mixing once sync tests pass.

Transport tracks playback intent, requested tick, and observed presentation tick separately. Scrubs move requested cursor immediately; observed frames confirm preview arrival. Drivers consume observations directly; views subscribe or unsubscribe to frame events while audio continues.

| Event                         | Transition and effect                                                                                                                                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Play or pause                 | Enter starting until ready; surface refusal reasons. Pause freezes observed position and stops reserved voices.                                                                                                                                                 |
| Seek                          | Invalidate old schedule. Keep one native seek in flight and newest queued target; coalesced callers receive a superseded result. Completion has no request ID—verify seeking state and reached position before accepting. Timeouts and disposal settle waiters. |
| Waiting or interrupted output | Freeze cursor and silence scheduled audio. On recovery, re-observe reference and schedule from recovered source offset.                                                                                                                                         |
| Rate change or loop boundary  | Acquire fresh clock anchor and schedule new generation. At range end, stop or seek to loop start.                                                                                                                                                               |
| Local edit while playing      | Replan affected voices (including playhead-spanning), reapply from mapped offset. Unaffected voices keep their nodes.                                                                                                                                           |

Reference video pairs frame PTS with expected display time, converted to audio clock via output timestamp's performance-time/context-time pair (compare time origins before subtracting). Fall back to callback arrival with estimated precision if frame timestamp is unusable; expose degraded capability if observations are unavailable. Diagnostics report clock source, precision, generation, dropped observations, and scheduled range.

Defaults: 25 ms wakeup, 100 ms lookahead (timer fills future work; Web Audio fires on sample grid). Adjoining audible spans on a continuous route obey:

1. Project start and end onto **absolute integer output samples**. Record end sample per project edge and generation; next contiguous span reuses it as start.
2. Project new span's far edge from latest clock observation. Keep shared start fixed; cap length change to 0.1% of nominal duration. When correcting, adjust source consumption rate to cover exact source range.
3. Start at exact source offset; stop explicitly at absolute end sample. Clear obsolete boundaries on discontinuities or schedule replacement. Independent voices keep separate continuity chains.
4. For long decoded stems, supply bounded contiguous source windows via asset provider for correction points (10 s windows measured; other sizes, non-unit-speed seams, and physical output latency are release tests).

Relative durations can double a boundary sample; two independent clock projections per seam can add an extra pulse; reusing the first projection for every edge accumulates drift. Shared start plus freshly projected far edge prevent all three.

## Waveforms, rendering and extension points

Peak requests key on asset ID, content version, stream/channel, samples per bucket, and tile index. Workers reduce actual finite samples per bucket to min/max pairs (including final partial bucket; empty buckets carry no samples). Placement, trim, and viewport stay outside the cache key; clips and handles render while waveforms load.

Batch uncached ranges and run optional Rust **1.100.0** SIMD inside the worker (batches < 4,096 samples use JS). Pass bounded contiguous Float32 input and caller-sized output; validate lengths before WASM offsets and refresh typed-array views after memory growth. Transfer worker-owned scratch buffers or copies—keep live playback buffers for the mixer. On SIMD/load/alloc failure, fall back to JS; without workers, run cancellable JS slices. Report effective compute backend separately from drawing backend.

The JS/WASM cutoff is tunable policy; measurements below establish two useful sizes, not a portable crossover. Both backends must emit identical min/max values including partial buckets. Bound PCM, tile, and GPU caches separately, favoring data near playback and viewport before evicting inactive entries.

Timeline reads visible placements via core's per-track interval index (`start < viewEnd && end > viewStart`, catching clips starting offscreen). One CPU layout feeds rectangles, hit regions, and stacking order to WebGL2, WebGPU, and Canvas 2D. Subtract viewport origin before float upload; rebuild from CPU state on device loss. Steady playback in a fixed viewport updates playhead and highlights without reuploading static clip buffers.

React, Svelte, SolidJS, and Vue mount the same view and submit identical commands from keyboard, pointer, and inspector trims. Panels subscribe to selected fields without owning the project store, audio graph, or draw loop.

## Evidence and implementation gates

Unless noted, measurements ran on Apple M1, macOS 26.5.2. The clock probe compared a pixel-coded flash against a pulse in the browser audio graph (WebKit used callback arrival where its frame display timestamp had a different time origin), measuring up to the output graph and estimated presentation ([measurements/clock-and-wasm.json](measurements/clock-and-wasm.json)). A 30-minute Apple M2 Pro run from captured output, window server display time, and audio device sample time measured p95 8.71 ms ([Captured output](clock-and-wasm.md#captured-output)).

| Observation                                                                                                                                                                                                                                                                                                                                  | Architectural consequence                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chrome, 30 min, 30 fps, 48 kHz: independent seam projections → 1,791/1,800 pairs, 135 unpaired pulses (paired p95 5.63 ms). Corrected → 1,800/1,800 pairs, 0 unpaired, p95 6.29 ms, max 33.46 ms.                                                                                                                                            | Gate on signal integrity and p95 (max slightly exceeded one 33.33 ms frame). Preserve missing/duplicate observation counts.                                                                                                                      |
| 44.1 and 48 kHz, four offline split fixtures × 3 browsers: 0 sample error. Chrome + 100 ms downstream delay: p95 105.38 ms.                                                                                                                                                                                                                  | Keep exact-sample test and independent negative control alongside realtime tests.                                                                                                                                                                |
| 1,048,576 samples worker round-trip medians (JS / Rust SIMD): Chrome 1.41 / 0.59 ms, WebKit 1.63 / 0.50 ms, Firefox 2.00 / 0.38 ms. At 4,096 samples, delta < 0.004 ms.                                                                                                                                                                      | Load WASM for large waveform batches; keep scalar clip queries in JS. Revisit Rust for late microsecond PTS batches if import profiles warrant.                                                                                                  |
| Shipping tile worker round-trip medians (JS / Rust SIMD), Chrome 157: 0.047 / 0.028 ms (4,096), 0.116 / 0.041 ms (65,536), 1.54 / 0.34 ms (1,048,576). At 1,048,576: Firefox 157 2.13 / 0.50 ms, WebKit 27.2 1.38 / 0.38 ms. Four-bucket SIMD reduction cut Chrome from 0.60 ms. [Recorded measurements](measurements/peaks.json)            | Worker uses WASM from 4,096 samples by default (tunable; single-machine data).                                                                                                                                                                   |
| 20,000-clip project, 1080p video, 8 audio sources, 60 s pan/zoom/drag on Apple M2 Pro: p95 main-thread frame work 3.9 ms WebGL2, 4.0 ms WebGPU, 4.8 ms Canvas 2D (median of 5 runs, spread ≤ 0.3 ms), 0.56–0.61% missed refreshes. [Recorded measurements](measurements/render.json)                                                         | Rendering target holds on Apple M1 on all three backends. Repeat on reference hardware before release with run-to-run variation.                                                                                                                 |
| 20,000 clips, 20,000 takes, 2,000 markers; commit + first view read medians: move 0.06 ms, take choice 0.06 ms, entity field 0.01 ms, take label 0.03 ms, add take 0.24 ms, split 1.23 ms (was 5–8 ms before shared lookups, same machine/minute). [Recorded measurements](measurements/commit.json)                                         | Revisions share unchanged lists/lookups with prior revision. Non-structural edits copy one list as a block and look up only named records; add/remove walks that list once.                                                                      |
| Same project: editor following via `replace` median 0.36 ms for one-clip diff from editor snapshot vs 75 ms from JSON copy. Shared session: peer move 0.40 ms, 0.44 ms with unanswered local edit, join 64 ms (was 75 ms, 77 ms, 152 ms before snapshot sharing, same machine/minutes). [Recorded measurements](measurements/session.json)   | Accept editor-issued snapshots by record (already validated, immutable). Two session documents share records untouched by pending transactions; compare by identity before content. Wire/storage snapshots are still parsed and validated whole. |
| Apple M2 Pro, 40 s project with candidate takes, prod builds: React, Svelte, SolidJS, Vue p95 main-thread frame work 1.2–1.7 ms vs vanilla 1.3 ± 0.7 ms; pointer move next-frame latency 16.8–17.2 ms p95 across playback, pans, zooms, drags. Missed refreshes within vanilla's spread. [Recorded measurements](measurements/wrappers.json) | Wrappers add no frame work: view subscribes directly; frameworks render only selected fields. Repeat on reference hardware before release with run-to-run variation.                                                                             |

Implement in dependency order:

1. **Headless core.** Golden fixtures: fractional-frame/sample conversions, source mapping, atomic trim/split/move, independent take choice, revision conflicts, undo/redo with stable IDs. Missing plugins survive save/load round trips.
2. **Clock and media driver.** Fake clocks for cancellation and ±100 ppm skew; offline samples for seam identity; browser probes for stalls, seeks, take replacement, long playback. Validate audio-only mode, long stems, and wired physical output before claiming release A/V budget.
3. **Vanilla view and waveform worker.** Match hit geometry and edits across all three backends. Force device loss, stale worker replies, and JS/WASM fallback. Verify small/large/partial tiles and zero static geometry uploads during steady playback.
4. **Wrappers and domain applications.** Run identical selection, seek, and edit traces across vanilla and the four latest-stable-major wrappers; compare snapshots and frame-time distributions. Selected-take inspector gets zero updates during steady playback with fixed selection/take. Build dubbing and podcast examples from public exports. [Wrapper release criteria](../ROADMAP.md#wrapper-acceptance-tests)
