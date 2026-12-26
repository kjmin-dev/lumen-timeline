# Vanilla Canvas timeline

Run `npm ci` and `npm run example:vanilla`, then open the printed local URL. The example plays offline with local media: a 24 s animated contour study, synthesized music, and an 8 s Opus dialogue clip (1 s lead plus padding) from eSpeak NG reading “The tide returns. Watch the contour lines drift across the inlet.” Regenerate the silent reference with `python3 examples/vanilla/media/generate.py` and FFmpeg (libvpx).

Load `@lumen-timeline/timeline/style.css` and call `mountTimeline(element, { editor, transport })`. `TimelineTransport` requires:

- `snapshot()` returning `{ playing, presentedTick, requestedTick }` (`requestedTick` is nullable; publish requests immediately, settle only the latest)
- `subscribe(listener)` returning a disposer
- `play()`, `pause()`, and `seek(projectTick)`

Any media transport or player adapter reporting project ticks qualifies. The example bridges its Web Audio scheduler and video frame callback.

Mount methods:

- `view.setViewport({startTick, pixelsPerSecond})` updates one mount.
- `view.update(options)` updates `snap`, `labels`, `waveforms`, `chrome`, `theme`, `layout`, `readOnly`, `shortcuts`, `formatTime`, `gridSpacing`, `clipStyle`, `renderTrackHeader`, `renderOverlay`, `events`, `edgeMode`, `followPlayhead`, `pixelsPerSecond`, and `startTick` without remounting (framework wrappers call this on every render). Equal config objects no-op; omitted keys persist. `pixelsPerSecond`, `startTick`, and `edgeMode` apply only when different from the last passed value, keeping user pan, zoom, and edge mode. `editor`, `transport`, and `renderer` are fixed per mount.
- `view.reveal(clipId)` scrolls a clip's lane into view and pans to its start if offscreen.
- `view.scrollToTrack(trackId)` scrolls a track row into view.
- `view.renameTrack(trackId)` opens the header's inline rename field.
- `view.deleteClips()`, `copyClips()`, `cutClips()`, `pasteClips()`, and `duplicateClips()` run the [clip shortcuts](#select-copy-and-delete-clips) for a host's own toolbar or menu, returning whether they did anything.
- `view.repaint(scope?)` triggers an `"all"` or `"overlay"` redraw after external callback state changes.

Ctrl/Command-wheel zooms at the pointer; Shift-wheel or the scroll slider pans; the ruler or its arrow keys seek. Click selects a clip; Shift-click toggles selection (or use the native clip navigator). `editor.session.select(ids)`, `getSelection()`, and `subscribeSelection(listener)` share ephemeral selection across views; undo prunes missing IDs.

Ruler and static clips cache separately from selection and the playhead. Track subrows come from complete track intervals and persist across horizontal pans. Each paint lays out visible rows once (rectangles, waveform columns, label crops in stacking order) for the backend to draw. Labels rasterize once into a DPR-scaled atlas. Painting and picking use CSS pixels; the backing canvas follows DPR.

- `view.hitTest({ x, y })` returns the clip, trim handle or body, track, tick, and whether the lane is drawn as [coverage](#level-of-detail), read from the layout.
- `view.getDiagnostics()` returns paint/layout counts, drawing backend, clips in the layout, coverage lanes/clips, and labels rasterized so far.
- `view.dispose()` releases observers, animation frames, subscriptions, DOM, and GPU context. The host owns `editor` and `transport`.

Checks (install Chromium with `npx playwright install chromium`):

- `npm test` and `npm run verify:timeline`: geometry, session, and real-browser checks. With every media request refused, `verify:timeline` confirms clips still draw, unplayable play leaves view and project unchanged, and edits keep takes and assets intact.
- `npm run verify:milestone`: milestone 2 acceptance across both workspaces and headless replay; pass `firefox` or `webkit` to `node examples/vanilla/verify-milestone.mjs`.
- `npm run verify:mounts`: updates every option on one view, then mounts/disposes 20 times asserting zero leaked editor, transport, or waveform subscriptions, resize observers, animation frames, or live WebGL2 contexts.
- Ten-second playback trace: asserts zero extra layout or static paint operations at a fixed viewport.

CI runs engine-parameterized traces in Firefox on Linux (silent PulseAudio) and WebKit on macOS (Safari's media stack): engine-dependent traces (media, audio, rendering, input) on pull requests, and all on `main`. List them with `node scripts/traces.mjs --list`.

## Markers

Saved markers draw as labeled flags on the ruler with thin lines across clips. Region markers (positive `duration`) also render translucent spans across the ruler and clip surface. With the ruler or clip surface focused:

- `]` / `[`: seek to next / previous marker
- `M`: add a marker at the playhead

The marker navigator lists markers in time order and seeks on selection. **Rename marker** and **Remove marker** act on the selected marker and are undoable.

Drags snap to markers (tie order: playhead, marker, neighboring clip edge, grid). Pass `snap: { markers: false }` to disable.

Both examples start with two markers, preserved by Save project and Reopen saved. The title row shows the last marker crossed during playback; seeking never updates it. See [Marker crossings](media-transports.md#marker-crossings).

`npm run verify:timeline` checks keyboard stepping, add/rename/remove/undo, unchanged music reservations during playback, and reopening the saved project. It then plays from 11 s, seeks the video element directly to 18.6 s, and checks only the 19 s marker is crossed.

## Candidates

Clips with [candidate takes](headless-editing.md#takes) show a caption after their name: active take label (or ID) plus count (`Guide · 3 takes`), or `No take · 3 takes` if none is active. Override with `labels: { take, takes, none }` (e.g. `{ take: "version" }` gives `Guide · 3 versions` and `No version`). Defaults are `take + "s"` and `"No " + take`; pass all three for other plural forms. Clips with a [rate](headless-editing.md#clip-speed) append speed percentage (`Guide · 3 takes · 125%`, or `125%` alone).

Selecting a take or editing the list repaints the clip. Relabeling repaints only tracks where the take is active. Unshown label or data changes repaint nothing.

The fixed-height **Takes** panel (preventing timeline shifts on selection) lists candidates in order:

- **Audition**: plays through the [transport](media-transports.md#audition) in the mix or **Isolated**; clicking again stops it.
- **Apply**, reorder arrows, and **Remove** (active take cannot be removed): each is one undoable edit persisted by Save project and Reopen saved.

The first line has three candidates: the recording, the same recording 0.25 s later, and a synthesized guide. The audio workspace calls them versions.

`npm run verify:takes` checks caption/repaint rules, isolated and cancelled auditions (video restores position), apply, reorder, remove, undo, and reopen in the video workspace, plus mix audition and renamed words in the audio workspace. Pass `firefox` or `webkit` to `node examples/vanilla/verify-takes.mjs`.

## Waveforms

Pass `waveforms` to `mountTimeline` or a [framework wrapper](frameworks.md) to draw waveforms for clips whose active take or direct `clip.source` has peaks. Each paint requests the visible source range at one bucket per CSS pixel column.

A provider is a plain object with no lifecycle, so define it in its own module. This one reads audio fetched by `decode` in [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration) on the main thread (suitable for short clips). For long sources, use [waveform tiles](waveforms.md).

```js title="peaks.js"
import { TICKS_PER_SECOND } from "@lumen-timeline/core";
import { decode } from "./host.js";

const buffers = new Map(); // assetId → AudioBuffer, once decoded
const listeners = new Set();

export const waveforms = {
  // Source time is content time plus the take's sourceAtContentZero, in ticks.
  peaks({ assetId, start, end, buckets }) {
    const buffer = buffers.get(assetId);
    if (!buffer) {
      if (!buffers.has(assetId)) {
        buffers.set(assetId, null);
        decode(assetId).then((decoded) => {
          buffers.set(assetId, decoded);
          for (const listener of listeners) listener(assetId);
        });
      }
      return null; // Nothing to draw yet.
    }
    const samples = buffer.getChannelData(0);
    const at = (tick) => Math.floor((tick / TICKS_PER_SECOND) * buffer.sampleRate);
    const from = at(start);
    const width = (at(end) - from) / buckets;
    const pairs = new Float32Array(buckets * 2).fill(NaN); // NaN columns are not drawn.
    for (let column = 0; column < buckets; column++) {
      const first = Math.max(0, Math.floor(from + column * width));
      const last = Math.min(samples.length, Math.floor(from + (column + 1) * width));
      let min = Infinity;
      let max = -Infinity;
      for (let i = first; i < last; i++) {
        min = Math.min(min, samples[i]);
        max = Math.max(max, samples[i]);
      }
      if (min <= max) pairs.set([min, max], column * 2);
    }
    return pairs;
  },
  // The view listens while it is mounted, and repaints the clips that play the asset.
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
```

Each tab mounts the view with the provider:

<!-- framework-tabs -->

**Vanilla**

```js title="main.js"
import { mountTimeline } from "@lumen-timeline/timeline";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { waveforms } from "./peaks.js";

// The page holds <div id="timeline"></div>.
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport, waveforms });
```

**React**

```jsx title="App.jsx"
import { Timeline } from "@lumen-timeline/react";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { waveforms } from "./peaks.js";

export function App() {
  return <Timeline editor={editor} transport={transport} waveforms={waveforms} />;
}
```

**Svelte**

```svelte title="App.svelte"
<script>
  import { timeline } from "@lumen-timeline/svelte";
  import "@lumen-timeline/timeline/style.css";
  import { editor, transport } from "./host.js";
  import { waveforms } from "./peaks.js";
</script>

<div {@attach timeline(() => ({ editor, transport, waveforms }))}></div>
```

**SolidJS**

```jsx title="App.jsx"
import { createSignal } from "solid-js";
import { createTimeline } from "@lumen-timeline/solid";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { waveforms } from "./peaks.js";

export function App() {
  const [element, setElement] = createSignal();
  createTimeline(element, () => ({ editor, transport, waveforms }));
  return <div ref={setElement} />;
}
```

**Vue**

```vue title="App.vue"
<script setup>
import { Timeline } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { waveforms } from "./peaks.js";
</script>

<template>
  <Timeline :editor="editor" :transport="transport" :waveforms="waveforms" />
</template>
```

<!-- /framework-tabs -->

Keep the provider outside component render functions: wrappers pass options every render and compare providers by identity, so a new instance resubscribes and repaints every clip.

- **Peaks.** `peaks` returns `buckets` min/max pairs in `[-1, 1]`, or `null` to draw nothing yet. Non-finite pairs are skipped. Moves keep the requested range; trims and `sourceAtContentZero` changes alter it.
- **Level and scale.** Peaks multiply by clip [gain](headless-editing.md#clip-gain) and clamp at ±1 (full height). An optional `scale(peak)` maps gained peaks to drawn height. `decibelScale(floor)` maps dB from `floor` (default `−42`) to `0 dB` so speech and quiet material retain shape; pass `{ peaks, subscribe, scale: decibelScale() }`. Visual only—sound is unaffected.
- **Late peaks.** Call the `subscribe` listener with `assetId` when peaks arrive or change to repaint only visible tracks playing that asset. The first notification repaints immediately; further ones in the same frame coalesce. Retargeting a take repaints tracks listing it. Disposing unsubscribes.
- **Scope.** Paints request only visible ranges. Use [waveform tiles](waveforms.md) for worker-built peaks, or supply any custom provider.

The video workspace's **Original dialogue** track holds a locked full-length reference stem playing original-language dialogue at track gain `0.35`, drawn via `createWaveformTiles` in the media worker to aid dub timing.

`npm run verify:waveforms` waits for tiles, confirms peaks fall inside phrases (not gaps) at two zoom levels, and verifies the stem is locked. On a separate mount, it checks blank pending peaks, single-track repaints, source ranges after move, left trim, and take offset changes, and unsubscribe on dispose. Pass `firefox` or `webkit` to `node examples/vanilla/verify-waveforms.mjs`.

## A live transport

Live transports such as `createLiveTransport` (`@lumen-timeline/live`) add `live: { edgeTick, atEdge }` to snapshots; no extra view option is needed. See [A timeline on a live broadcast](live-timeline.md).

- **Growing ruler.** Spans `edgeTick` (newest tick) plus 90% of visible width, so the edge can sit 10% from the left. The readout total is `edgeTick`.
- **Following.** While `atEdge`, passing 90% width pages forward so the playhead returns to 10% from the left. User pan, `setViewport` with `startTick`, or `reveal` stops following. `view.followEdge()` or returning to the edge resumes it immediately. Track state via `events.onFollowChange(following)` and `getDiagnostics().following`.
- **Growing clips.** `streams: { end(assetId, streamId), subscribe(listener) }` reports each growing stream's end in source ticks. `open` clips ([schema 3](headless-editing.md#clips-that-follow-a-stream)) lay out, hit-test, and draw waveforms to that end, relayout on growth with no project revision, and have no right trim handle. `@lumen-timeline/live` provides `recordingStreams` for recordings.

`npm run verify:live-growth` checks a synthetic 2 h recording growing 1 s/s: open clip growth (no revision or right handle), ruler extension, paging, pan-unfollow, `followEdge()`, whole-recording peaks with zero sample reads, and frame work within target (reported, not checked, on CI shared runners).

## Rendering

Pass `renderer` to `mountTimeline` to choose how clips are drawn. Every backend draws the same CPU layout, so geometry, stacking, hit tests and edits are the same on each.

| `renderer`       | Draws through                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `auto` (default) | WebGL2 on a hardware GPU. Canvas 2D where WebGL2 is missing or would run on a software rasterizer such as SwiftShader. |
| `webgl2`         | WebGL2 wherever it exists, a software rasterizer included, else Canvas 2D.                                             |
| `webgpu`         | WebGPU once its device is ready. WebGL2 or Canvas 2D until then, and while a lost device is replaced.                  |
| `canvas2d`       | Canvas 2D only. The view creates no GPU context.                                                                       |

- **GPU frames.** Visible quads draw in one instanced call. A task's first paint draws immediately—matching ruler, overlay, and playhead in the same frame, including inside animation frame callbacks. Subsequent paints in that task coalesce into one trailing draw of the latest layout. Geometry uploads only when layout changes; only changed label atlas rows upload. At a fixed viewport and project, playback moves the DOM playhead and uploads nothing. Canvas 2D draws immediately, repainting only changed rows.
- **Device loss.** On WebGL2 context loss or WebGPU device loss, the view swaps in a fresh canvas and draws on the next backend from its CPU layout immediately, switching back on restore or replacement. Viewport, selection, active drags, and edits persist. WebGPU replaces a lost device up to three times.
- **Diagnostics.** `getDiagnostics()` reports requested `renderer`, active `backend`, `fallback` reason when they differ (e.g. `WebGL2 would run on a software rasterizer` or `The WebGPU device was lost`), `staticUploads` (geometry uploads since mount), and `deviceLosses`.

The example accepts `?renderer=webgpu`, `webgl2`, or `canvas2d`.

`npm run verify:renderers` tests Canvas 2D, WebGL2, and WebGPU at DPR 2 (6 tracks, 36 clips, captions, waveforms):

- Hit tests agree over a 1,357-point grid. Fills and backgrounds match; < 2% of the clip canvas differs from Canvas 2D (~0.2% typical, at clip/waveform edges), including after panning in new atlas rows.
- An animation-frame paint reaches GPU canvases inside that callback; eight more in the same task draw once at task end. Steady playback uploads/repaints nothing.
- Pointer/keyboard edits (select, move, trim, split at playhead, undo, redo) produce identical project state and selection.
- Mid-playback device loss falls back with matching fills, viewport, and selection, then restores; mid-drag device loss commits the same move as Canvas 2D.
- Internal `readPixels` reads each backend's pipeline directly (not screenshots) in Chromium's new headless mode (the older shell loses WebGPU on software adapters). CI sets `LUMEN_SOFTWARE_GPU=1` (SwiftShader).

Pass `firefox` or `webkit` to `node examples/vanilla/verify-renderers.mjs`. Where an engine lacks a backend (WebGPU in Playwright's Firefox, or WebGL2 in Firefox on Linux without a GPU), it checks fallback drawing and `fallback` reporting instead.

### Benchmark

`npm run bench:render` runs the [rendering fixture](../ROADMAP.md#engine-acceptance-targets) in Google Chrome across backends: 2 h timeline, 40 tracks, 20,000 clips, 12 visible rows at 1,440 × 900 CSS px (DPR 2), 1080p video, 8 audio tracks on the audio transport, and 408 waveform tile sources (`examples/bench`).

Each 60 s trace runs 20 s panning, 20 s zooming (0.6–630 px/s), and 20 s pointer drags (1 move/frame), recording main-thread frame work (frame start to render end) and missed refreshes. Earlier, 10 cold seeks (then the same 10 warm) time tile build and draw. Memory and peak-worker round trips are recorded; `--write` saves results to [`docs/measurements/render.json`](measurements/render.json).

Measured on [reference hardware](../ROADMAP.md#engine-acceptance-targets) (Apple M2 Pro, Chrome 158, ANGLE Metal, headless, 5 interleaved runs, load average ~2.5–3.5 from background work). `--runs 5` records all runs; detailed columns show each backend's median run by p95:

| Backend   | Frame work p50 / p95 / p99 | Missed refreshes | p95 over 5 runs: median ± spread (max) | Missed over 5 runs: median ± spread (max) | Cold seek: built / drawn | Warm seek: built / drawn | JS heap | Tiles    | GPU      |
| --------- | -------------------------- | ---------------- | -------------------------------------- | ----------------------------------------- | ------------------------ | ------------------------ | ------- | -------- | -------- |
| WebGL2    | 2.3 / 3.9 / 5.6 ms         | 0.61%            | 3.9 ± 0.3 ms (4.1)                     | 0.61 ± 0.31% (0.86%)                      | 9 / 17 ms                | 2 / 17 ms                | 126 MiB | 66.8 MiB | 16.3 MiB |
| WebGPU    | 2.6 / 4.0 / 5.8 ms         | 0.56%            | 4.0 ± 0.1 ms (4.1)                     | 0.56 ± 0.08% (0.58%)                      | 9 / 17 ms                | 2 / 17 ms                | 126 MiB | 66.8 MiB | 16.3 MiB |
| Canvas 2D | 3.0 / 4.8 / 6.2 ms         | 0.53%            | 4.8 ± 0.2 ms (4.9)                     | 0.56 ± 0.06% (0.58%)                      | 9 / 17 ms                | 3 / 17 ms                | 136 MiB | 66.8 MiB | 0        |

An earlier single run on an Apple M1 (Chrome 157) measured p95 5.2, 5.7, and 6.4 ms and 0.69–0.92% missed refreshes.

- **Targets.** Every backend and run stayed within 8 ms p95 and 1% missed refreshes (worst: 4.9 ms, 0.86%).
- **Missed refreshes.** Nearly all occurred in the drag phase (each pointer move is a test-runner round trip). Idle playback missed 0% in 14 of 15 traces and 0.17% in the other. Earlier heavier-load M1 runs missed up to 2.4%.
- **Seeks.** Cold seeks built 88 tiles; drawing happens the next frame after tiles finish (~1 refresh).
- **GPU memory.** Mostly the 16 MiB label atlas.

Two changes cut zoom-phase p95 from ~22 ms to 4–6 ms: skipping labels on clips under 24 px (preventing atlas refills) and reading source summaries instead of whole tiles when zoomed out (preventing eviction/rebuild churn).

## Scale

View work scales with visible content, not project size:

- Paints lay out only visible rows in the visible range via the core's per-track interval index.
- Pan and zoom redraw ruler and layout without touching headers or measuring DOM layout (sizes and scroll position are read on mount changes, not during paint).
- Vertical scroll shifts the header list, updates only entering/exiting rows, and skips the ruler.
- The clip navigator patches only edited clips' options, inserting new clips in project order.
- Labels stay in the atlas while they fit; when full, the atlas clears and re-lays out to hold one paint's labels.

`npm run verify:scale` mounts the benchmark shape (2 h, 40 tracks, 20,000 clips, 1440 × 900 CSS px, DPR 2, 12 visible rows):

- At three zoom levels (down to full project), layout matches a direct clip count.
- 60 pans skip headers and navigator; 60 more in one task add no extra Chromium layout passes.
- 3 vertical scrolls change 2 headers in row order without drawing the ruler.
- Split and undo add/remove one navigator option in project order.
- One waveform notification repaints immediately; a burst of 10 repaints twice; a full-row paint clears pending waveform repaints.
- Panning across thousands of distinct labels (beyond atlas capacity) keeps labels drawing.
- Hit tests distinguish clip body, handle, empty track, and outside.

Pass `firefox` or `webkit` to `node examples/vanilla/verify-scale.mjs`, optionally followed by a renderer (e.g. `chromium webgl2`). CI runs the default backend and WebGL2.

### Level of detail

When a lane holds more clips than pixel columns, it draws per-column coverage instead of individual clips: full clip edge color where clips touch, half where half covered, lane color in gaps. Shades round to quarters; occupied columns show at least the lightest shade. Coverage uses track colors (`clipStyle` and clip `color` apply only to individual clips).

- **When.** Lanes aggregate when average visible clip width is below `layout.aggregateBelow` CSS px (default `1`, so the 20,000-clip benchmark still draws every clip; `0` disables). Each lane decides independently.
- **Individual clips.** Clips ≥ 12 px wide, selected clips, and the clip showing take lanes draw normally over coverage (labels, waveforms, handles, hit regions). Selecting a narrow clip via navigator or host draws it individually until deselected.
- **Hits.** Coverage has no hit regions: `hitTest` returns no clip and sets `TimelineHit.aggregated` to `true`, letting hosts zoom in.
- **Work.** The first aggregating paint summarizes each track's lanes once (from lane start order); track edits drop the summary. Coverage costs one search per column and wide clips scale with matches found. `getDiagnostics()` reports `aggregatedLanes`, `aggregatedClips`, and `visibleClips` (individual clips only).

`npm run verify:lod` tests 230,160 clips on 40 tracks (2 h, 1440 × 900 CSS px, DPR 2, whole project in view) on Canvas 2D, WebGL2, and WebGPU: coverage plus individual clips equal visible clips; p95 main-thread work stays within 8 ms (vs. 8–22 ms in Chromium with `aggregateBelow: 0`, as short as a quarter of the clips); hit tests, full/half coverage colors, selecting/moving/deselecting narrow clips, split/undo, zoomed-in and `aggregateBelow: 0` counts, and cross-backend pixels/hits all match. Pass `firefox` or `webkit` to `node examples/vanilla/verify-lod.mjs`. CI runs with SwiftShader (8 ms target reported, not checked).

## Script

The video workspace gives each speaker a track (`Narrator`, `Keeper`) alongside music and the reference stem. The fixed-height **Lines** list (`examples/vanilla/lines.mjs`) shows clips carrying a line in timeline order: speaker (track), range, active take, source text, and translation. Split lines show parts (e.g. `part 1 of 2`).

- **Select and reveal.** Clicking a row selects its clip and calls `view.reveal(clipId)`, updating inspector, take, and line panels. Selecting in the timeline marks and scrolls the row inside the list without scrolling the page.
- **Line play.** **Play line** seeks to the clip and calls [`play({ until })`](media-transports.md#play-to-a-stop) with its end. Normal playback starts at the playhead. Rows read **Playing** while playback is inside them regardless of focus.

`npm run verify:lines` checks rows, select/reveal, unchanged page scroll, line-end stop, split parts, text edit/undo (video workspace), and line play (audio workspace). Pass `firefox` or `webkit` to `node examples/vanilla/verify-lines.mjs`.

## Lines and generation

`examples/vanilla/generation.mjs` (`studio.generation`) demonstrates a host take generator unknown to core:

- **Lines.** Clips reference lines via custom `lineId` (copied to both halves on split). Source text, translation, and text revision live in `studio.line` entity data. **Save text** writes translation and advances the revision in one edit.
- **Requests.** **Generate take** snapshots line, text revision, and content range; the simulated generator derives audio solely from that request after configurable latency.
- **Results.** One transaction checks `expectData` (text revision) and `expectClip` (`lineId`), then runs `addTake` storing the request in `studio.generation`. Stale results fail atomically with `expectation-failed`. Applying a take is a separate edit.
- **Job log.** **Generation jobs** keeps every applied or rejected job and its asset.
- **Reopen.** Saved projects retain each take's request and rebuild its audio before playback.

`npm run verify:studio` runs milestone 3's exit criteria in CI (video workspace): edits text, generates/auditions/applies a take, splits at 14 s, regenerates only the right half, undoes apply, reopens, checks left-half candidates/plan/samples are unchanged, then edits text mid-slow-job to verify rejection, unchanged line, and job log entry. Pass `firefox` or `webkit` to `node examples/vanilla/verify-studio.mjs`.

## Edit clips

Drag a clip body to move the selection, or a visible endpoint to trim. Shift-click toggles selection. Clipped viewport edges still pick the body when the trim handle is offscreen. In the example, music and reference stem tracks are locked; speaker tracks reject overlaps.

A dashed overlay previews moves/trims; release commits exactly that preview as one transaction. Scrolling, zooming, or a remote edit under a held drag updates the preview; removing the destination track cancels the drag. Clips under 24 px keep their middle half for moving, with narrower trim handles. Escape, pointer cancel, lost capture, disposal, or changing a selected placement cancels the drag (independent metadata writes do not). Release validates absolute intent against the latest sequence and track constraints.

**Wheel.** `Ctrl/Command`-wheel zooms at the pointer: a trackpad pinch follows the fingers, a mouse notch steps ~20%. `Shift`-wheel or a mostly horizontal wheel pans; a mostly vertical one scrolls tracks, then the page.

**Touch.** One finger on empty space pans time and tracks; two fingers pinch-zoom and pan. A finger on a clip selects or drags it (in `readOnly`, it pans). A vertical swipe the track list cannot follow scrolls the page.

**Edges.** Dragging a clip, trim, or marquee into the last 32 px of the surface scrolls it, faster near the edge. The preview scrolls along, so release still commits what it shows.

**Preview events.** `events.onEditPreview(preview)` reports what a drag would commit, before it does: use it to show a length, a cost, or a conflict while the pointer is still down. It runs each time the outcome changes, not on every pointer move.

```js
const events = {
  onEditPreview(preview) {
    // `result` is what `editor.preview` returns: the changed clips, or why they are refused.
    const moved = preview?.result.ok ? preview.result.placements : [];
    const clips = editor.getSnapshot().clips;
    showTotals(clips.map((clip) => moved.find((next) => next.id === clip.id) ?? clip));
    showConflict(preview && !preview.result.ok ? preview.result.reason : "");
  },
};
```

- **`preview.commands`** lists what a release dispatches as one transaction: a `move`, `trim`, or `retime`, or the two `trim`s of a roll.
- **`null`** means nothing is previewed any more: once after the release's commit, after a cancel (including `readOnly`, a remote change to a dragged clip, and `dispose()`), and while a move points at no track. The commit comes first, so the clips never appear to jump back.
- **Overlay.** The event runs before the view paints that preview, so a `renderOverlay` that reads the state it sets is in step without a `repaint`.
- **Not reported.** Keyboard and form edits, take choices, and marquees commit at once or change no clip. The editor's snapshot, history, and subscribers see nothing until the release.

**Stretch mode** changes [speed](headless-editing.md#clip-speed) instead of trimming: one `retimeClip` by duration keeps the opposite edge anchored and content intact. Toggle via the toolbar's **Stretch** switch (`chrome.stretchToggle`) or `R` on the focused clip surface; `events.onEdgeModeChange` reports changes, and `edgeMode: "stretch"` sets the initial mode. Stretch drags show a column cursor and stop where rate leaves `0.25–4` or start passes `0`. Retimed clips append their rate (e.g. `125%`).

**Roll mode** moves a cut: where two clips of a track meet, dragging either edge shortens one and lengthens the other, and nothing else moves. Use it to retime an edit point, a take change in a comp, or a handover in a schedule without opening a gap. Toggle via the toolbar's **Roll** switch (`chrome.rollToggle`) or `N` on the focused clip surface, or set `edgeMode: "roll"`. One mode holds at a time; `"trim"` is the default.

- **One edit.** Two `trimClip` commands in one transaction, so one undo restores both clips. Each clip's content stays where it was on the timeline.
- **What counts as a cut.** One clip ends on the exact tick the next one starts. Where several clips of a mixing track share that tick, the one in the same lane rolls. An edge that meets nothing is trimmed: the cursor shows a column over a cut and plain arrows elsewhere.
- **Limits.** The drag stops where either clip reaches `minClipDuration` or the end of its `contentBounds`. It snaps like a trim, but not to the clip that gives way. A change to either clip cancels it.

Snapping options: `snap: { gridTicks, tolerancePx, neighbors, playhead, markers }`. Nearest target within `tolerancePx` wins (tie order: playhead, marker, neighboring boundary, grid). Hold `Alt` to bypass; set `gridTicks` or `tolerancePx` to `0` to disable grid or all snapping.

Keyboard and numeric controls:

- Numeric edit: choose **Move**, **Trim start**, or **Trim end**, enter a signed delta in seconds, and activate **Apply**. **Roll start** and **Roll end** move the cut at that edge in any mode, and are refused where no clip meets it. **Speed** takes a percentage (starting from the clip's own) and applies one `retimeClip` keeping clip start.
- `Space` plays or pauses while the clip surface or ruler is focused. Buttons and fields keep their own `Space`.
- Clip surface focused: `Left`/`Right` nudges one grid interval; `S` splits at the playhead and selects the new right-hand clip.
- History: `Ctrl/Command-Z` undoes; `Ctrl/Command-Shift-Z` or `Ctrl-Y` redoes. Both work from any control in the view. Text entry and IME composition keep native shortcuts.
- Physical-key shortcuts: on non-Latin scripts (e.g. Korean 2-Set `ㄴ`, Russian `ы`), `S`, `M`, `T`, `R`, `N`, brackets, and `Ctrl/Command` with `Z`, `A`, `C`, `X`, `V`, or `D` follow the physical key. Latin layouts (Dvorak, AZERTY) keep their own letters.

A polite live region announces keyboard/button edits: `"Line split at 00:04.000"`, `"Line, 00:05.000 to 00:07.000"`, `"3 clips moved"`, `"Undone"`, and `"Redone"`. Override with `labels.clipSplit` (`{name}`, `{time}`), `labels.clipEdited` (`{name}`, `{start}`, `{end}`), `labels.clipsMoved` (`{count}`), `labels.undone`, and `labels.redone`. Whole-clip actions use `labels.clipsDeleted`, `clipsCopied`, `clipsCut`, `clipsPasted`, `clipsDuplicated`, and `clipsSelected`, where `{clips}` is the clip's name or `labels.clipCount` (`"3 clips"`). Rejected edits speak the status-line reason. The time readout is a timer (read on demand, silent during playback).

### Select, copy, and delete clips

Drag across empty lane space with a mouse or pen to select every clip the marquee touches. `Shift` adds to the selection; `Escape` restores the previous one. With the clip surface focused:

| Keys                   | Action                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `Ctrl/Command-A`       | Select every clip                                                                              |
| `Delete` / `Backspace` | Delete the selection                                                                           |
| `Ctrl/Command-C` / `X` | Copy / cut the selection                                                                       |
| `Ctrl/Command-V`       | Paste: the earliest clip starts at the playhead; the rest keep their relative times and tracks |
| `Ctrl/Command-D`       | Duplicate: copies start where the selection ends                                               |

- **One edit.** Each is one undoable transaction, and new clips become the selection. A locked track, an overlap, or a plugin refusal rejects all of it and reports the reason.
- **Copies.** Pasted clips keep every field, including a host's own, and share takes by ID. New IDs come from the editor's [`actor`](headless-editing.md#generated-ids-and-replay); clips carrying host fields that `addClip` does not take are added through one `replay` under random IDs instead. Neither collides across collaborating editors.
- **Open clips.** A copy of an [open clip](headless-editing.md#clips-that-follow-a-stream) is closed at the length reached when copied; only the original keeps growing.
- **Clipboard.** Held in memory per editor and shared by its views; the system clipboard is untouched. `Ctrl/Command-C` and `X` stay native while page text is selected.
- **Limits.** `readOnly` keeps selecting and copying. `shortcuts: false` leaves the keys to the host, which can call the `view` methods.

### Follow the playhead

`followPlayhead: true` pages the view during playback: past 90% of the width, the playhead returns to 10% from the left. It is off by default, so the viewport moves only when the user or host moves it. Panning, `setViewport` with `startTick`, or `reveal` stops following until playback starts again or the host calls `view.followEdge()`; `events.onFollowChange(following)` reports both. A drag holds the page until it ends. [Live transports](#a-live-transport) follow their edge regardless of this option.

`npm run verify:editing` (pass `firefox` or `webkit` to `node examples/vanilla/verify-editing.mjs`) checks these keys and methods, marquees, `Space`, following, edge scrolling, [preview events](#edit-clips), and rolling (both edges, limits, lanes, snapping, cancels, `N`, switch, form), and that text entry, selected text, `readOnly`, and `shortcuts: false` are left alone.

### Screen readers and input methods

Two manual macOS checks run Chrome and WebKit (Safari's engine) in the background—a watchdog fails either if it steals focus:

- **`node examples/vanilla/verify-assistive.mjs [chrome|webkit]`**: uses the macOS accessibility API (VoiceOver's interface). Checks control roles, names, and values; seeks via slider increment/decrement; presses Snap, Zoom, Split, Undo, Redo, and Mute; focuses and moves the clip surface and a track header via keyboard; renames a track by setting its field value; logs announcements. Ten seconds of playback must announce nothing.
- **`node examples/vanilla/verify-ime.mjs [chrome|webkit]`**: composes Korean via Chrome DevTools Protocol IME commands and WebKit `NSTextInputClient`. `한국` (rename field) and `전환` (marker label) each commit as one edit on the post-composition Enter; Enter and Escape consumed during composition leave both fields untouched. Also tests Korean and Russian letter shortcuts.

Neither drives VoiceOver speech or an input method's own window (those need keyboard focus).

**Save project** writes the immutable JSON snapshot to local browser storage; **Reopen saved** loads it into a new editor with the same clip IDs, offsets, and active takes, a fresh selection, and empty undo/redo stacks. The browser regression repeats the move and trim via pointer and numeric controls and checks the music node and end reservation throughout playback.

## Rename and reorder tracks

Built-in track headers form a single-tab-stop list showing each track's name (or ID if unnamed).

- **Rename.** Double-click a name, or press `Enter`/`F2` on a focused header, to edit with the existing name selected.
  - `Enter` or blur commits one undoable `updateTrack` edit (`Enter` returns focus to the header). `Escape` cancels.
  - Drafts are trimmed; blank or unchanged drafts create no edit or undo entry.
  - `Enter` during IME composition only confirms composition. Switching windows keeps the draft open.
  - `view.renameTrack(trackId)` scrolls a track into view and opens its field (useful after `commands.addTrack`).
- **Reorder by pointer.**
  - Drag a header (mouse/pen) or its left-edge hover grip (touch). Presses under 4 px remain clicks/double-clicks.
  - During drag, the header dims, a ghost follows the pointer, and a midpoint drop line spans headers and clips (hidden over no-op gaps). Rows stay fixed until drop.
  - Holding within 32 px of the list's top/bottom auto-scrolls (faster near the edge).
  - Drop commits one `reorderTracks` edit. `Escape`, cancelled pointer, or leaving the window discards it.
- **Keyboard.** On a focused header: `Up`/`Down` move focus; `Home`/`End` jump to ends; `Alt` + `Up`/`Down`/`Home`/`End` moves the track (one undoable edit, focus follows and scrolls into view, polite announcement `"Music moved to position 2 of 4"`, customizable via `labels.trackMoved` with `{name}`, `{position}`, `{count}`); `Ctrl/Command-Z` undoes.
- **Persistence.** Focused headers and open drafts survive scrolling out of view and external track reorders. Tab focus scrolls partly hidden headers into view.
- **Disabling.** `chrome: { trackRename: false }` and `chrome: { trackReorder: false }` disable gestures individually; `"minimal"` and `false` presets disable both. `readOnly` disables both while keeping arrow-key focus. `shortcuts: false` keeps pointer gestures only.
- **Custom headers.** Opt in via `renderTrackHeader` markers: `data-lt-track-grip` (drag handle + `Alt+Arrow` keys) and `data-lt-track-name` (double-click swap target, restored and re-rendered on commit). Other controls keep their own events.
- **Labels.** `labels.trackName` names the rename field; `labels.reorderTrack` sets the grip tooltip.

`npm run verify:tracks` (pass `firefox` or `webkit` to `node examples/vanilla/verify-tracks.mjs`) checks list semantics, double-click/`Enter`/`F2` rename (commit, `Escape`, blank/unchanged, IME `Enter`, blur, undo), arrow focus and `Alt+Arrow` moves, drag threshold/ghost/drop line/single edit, no-op drop and `Escape`, auto-scroll, focus/draft persistence across scrolls and outside edits, `view.renameTrack`, `readOnly`/chrome flags/`"minimal"`, and custom header markers.

## Appearance

`theme: { scheme: "light" | "dark" }` (default `"dark"`) sets DOM chrome and canvases together and updates live via `view.update({ theme })`. The root element sets `data-lt-scheme`. Other `theme` fields override individual colors or fonts.

- **Toolbar.** Round play button, playhead time/project length, clip and marker navigators, undo/redo (`chrome.history`), **Add marker**, **Snap** (`chrome.snapToggle`), **Stretch** (`chrome.stretchToggle`), **Roll** (`chrome.rollToggle`), and zoom buttons with percentage relative to mounted `pixelsPerSecond`. With Snap off, drags follow the pointer; `snap` still configures targets when on.
- **Panel.** Headers, ruler, lanes, and thin scroll bar share one surface; hairlines separate tracks, and lanes run edge to edge. The scroll bar hides when the full timeline fits and appears on keyboard focus. `theme.grid` draws behind clips (transparent by default).
- **Ruler.** Time labels sit right of ticks. Markers occupy a lane above labels as tinted flags (duration markers tint their span); `theme.rulerMarkerBackground` sets solid-flag text color. Clicking a flag selects and seeks. Marker lines run behind clips and coverage. The 1 px playhead has a ruler cap.
- **Clips.** Hairline-bordered blocks with name and caption above a filled waveform. Captions show only when they fit completely; empty `label` and `null` caption (via `clipStyle`) give full height to the waveform. Palette entries give `fill`, `stripe` (accent bar and edge tint), `waveform`, and `text`. Dark scheme uses deep fills/bright waveforms; light uses pale fills/vivid waveforms. Within a scheme, fills share lightness; names keep 7:1 contrast and waveforms 3:1. `track.color`/`clip.color` act as waveform accents that derive fill and text colors. A `clipStyle` returning only `fill` gets contrasting name and waveform ink. Locked tracks use `theme.locked` (neutral grey).
- **Selection.** Selected clips show a thin ring and inner edge grips (where wide enough). One selected clip also shows a floating toolbar (`chrome.clipToolbar`) with **Split** (at playhead, like `S`) and **Takes** (when ≥ 2 candidates).
- **Take lanes** (`chrome.takeLanes`). **Takes**, `T`, or `view.showTakeLanes(clipId)` displays candidate lanes with waveforms under the track (active in clip colors, others grey). Clicking a lane or header-column name commits one undoable `selectTake` edit. When `events.onTakeAudition` is set, each name gets an audition button calling `{ clipId, takeId }` (the view plays nothing itself). Changing selection closes lanes; `view.showTakeLanes(null)` closes them manually.
- **Track headers** (`chrome.trackControls`). Show mute/solo switches (`updateTrack`), a lock mark if locked, and gain line/dB readout. `M` and `S` toggle on a focused header. Custom `renderTrackHeader` replaces them.
- **Forms.** Marker form shows while a marker is chosen; edit form shows while clips are selected.
- **Narrow mounts.** Root sets `data-lt-size`: under `1080 px` navigator captions drop; under `640 px` length, zoom percentage, and gain meters drop; under `460 px` mute and solo drop too.

`npm run verify:chrome` (pass `firefox` or `webkit` to `node examples/vanilla/verify-chrome.mjs`) tests scheme switching, marker flags, clip toolbar, take lanes (button, key, list, lane, API, audition), snap toggle, stretch drags (switch, `R`, `edgeMode`), speed field, mute/solo, `readOnly`, and chrome flags.

## Customization and headless canvas

Customize or strip down built-in UI without replacing layout or GPU rendering:

- **Chrome (`chrome`).** Shows all controls by default. Pass `"minimal"` (ruler, headers, clip surface only), `false` (bare clip canvas), or an object toggling `toolbar`, `ruler`, `trackHeaders`, `scrollBar`, `markerEditor`, `editToolbar`, `status`, `clipNavigator`, `markerNavigator`, `trackRename`, `trackReorder`, `history`, `snapToggle`, `stretchToggle`, `rollToggle`, `clipToolbar`, `takeLanes`, and `trackControls`. Hiding `clipNavigator` skips `<option>` maintenance.
- **Localization (`labels`).** Overrides text for built-in controls (`play`, `pause`, `tracks`, `clip`, `selectClip`, `marker`, `selectMarker`, `addMarker`, `markerLabel`, `renameMarker`, `removeMarker`, `scroll`, `zoomIn`, `zoomOut`, `operation`, `move`, `trimStart`, `trimEnd`, `delta`, `apply`, `splitAtPlayhead`, `undo`, `redo`, `trackName`, `reorderTrack`, `trackMoved`, `clipSplit`, `clipEdited`, `clipsMoved`, `clipCount`, `clipsDeleted`, `clipsCopied`, `clipsCut`, `clipsPasted`, `clipsDuplicated`, `clipsSelected`, `undone`, `redone`, `snap`, `split`, `takeLanes`, `mute`, `solo`, `locked`, `audition`, `stretch`, `roll`, `rollStart`, `rollEnd`, `speed`, `speedPercent`) and candidate captions (`take`, `takes`, `none`).
- **Theming and layout (`theme`, `layout`, CSS variables).** Set `theme.scheme` (see [Appearance](#appearance)), override canvas/overlay fields (`rowEven`, `rowOdd`, `grid`, `selectionStroke`, `handleFill`, `ghostFill`, `ghostStroke`, `marker`, `rulerText`, `rulerMarkerBackground`, `labelColor`, `nameFont`, `captionFont`, `rulerFont`, `markerFont`, `palette`, `locked`), and style DOM chrome with `--lt-*` variables in `@lumen-timeline/timeline/style.css`. `layout: { laneHeight, rowInset }` defaults to `47` and `10` (44 px clip with name above waveform; clips under 30 px use full height for waveforms). `layout.aggregateBelow` configures [coverage](#level-of-detail).
- **Time and grids (`formatTime`, `gridSpacing`).** `formatTime(tick)` formats ruler labels, time readouts, and ARIA labels (e.g. SMPTE timecode, bars/beats, frames). `gridSpacing(pixelsPerSecond)` sets grid intervals dynamically.
- **Hooks (`clipStyle`, `renderTrackHeader`, `renderOverlay`).** `clipStyle(clip, track, trackIndex)` overrides colors, label, or caption (projects also support static `color` on clips and tracks). `renderTrackHeader(track, context)` populates virtualized header rows with custom DOM controls. `renderOverlay({ ctx, width, height, scrollTop, view, snapshot, selection, pixelAt, tickAt, boxOf })` draws 2D graphics above clips; call `view.repaint("overlay")` or `view.repaint("all")` when external state changes.
- **Read-only, shortcuts, events (`readOnly`, `shortcuts`, `events`).** `readOnly: true` disables drag, keyboard, and form mutations while preserving selection, seek, zoom, and pan; it defaults to `true` when the editor's `readOnly` gives a reason (e.g. a [later schema](plugins-and-persistence.md#schema-versions)). `shortcuts: false` delegates all keybindings to the host. `events` accepts `onClipClick`, `onClipDoubleClick`, `onContextMenu`, `onTrackClick`, `onViewportChange`, `onTakeAudition`, [`onEditPreview`](#edit-clips), `onEdgeModeChange`, and `onFollowChange`.

`npm run verify:reusability` tests chrome presets, dynamic theme/layout/i18n updates, custom `renderTrackHeader` (mute/solo/gain), `clipStyle`, `renderOverlay`, `readOnly`, `events`, region markers, direct `clip.source` waveforms, and live `addTrack`/`reorderTracks`/`removeTrack`/`addClip`/`removeClip` edits on GPU and Canvas 2D.
