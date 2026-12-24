# Waveform tiles

`createWaveformTiles` (`@lumen-timeline/media`) builds clip peaks from host PCM in a module worker (Rust SIMD for large batches), caches tiles within a byte budget off the main thread, and satisfies the timeline's [`waveforms` option](vanilla-timeline.md#waveforms). [Plan](plans/scale-rendering.md#waveform-tiles)

`tiles.js` builds tiles for assets decoded by [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration), calling `invalidate` when each finishes:

```js title="tiles.js"
import { bufferPeakSource, createWaveformTiles } from "@lumen-timeline/media";
import { decode } from "./host.js";

export function createTiles(assetIds) {
  const sources = new Map(); // assetId → PeakSource
  const tiles = createWaveformTiles({ source: (assetId) => sources.get(assetId) ?? null });
  for (const assetId of assetIds)
    decode(assetId).then((buffer) => {
      sources.set(assetId, bufferPeakSource(buffer)); // channel 0, version 0
      tiles.invalidate(assetId);
    });
  return tiles;
}
```

Create on mount and dispose on unmount to manage the worker. Each tab is a standalone file:

<!-- framework-tabs -->

**Vanilla**

```js title="main.js"
import { mountTimeline } from "@lumen-timeline/timeline";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { createTiles } from "./tiles.js";

// The page holds <div id="timeline"></div>.
const waveforms = createTiles(["voice-a", "voice-b"]);
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport, waveforms });

// When the page stops showing the timeline: view.dispose(), then waveforms.dispose().
```

**React**

```jsx title="App.jsx"
import { useEffect, useState } from "react";
import { Timeline } from "@lumen-timeline/react";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { createTiles } from "./tiles.js";

export function App() {
  // Made in an effect, so StrictMode's second mount gets tiles that are not disposed.
  const [tiles, setTiles] = useState(null);
  useEffect(() => {
    const created = createTiles(["voice-a", "voice-b"]);
    setTiles(created);
    return () => created.dispose();
  }, []);
  return <Timeline editor={editor} transport={transport} waveforms={tiles ?? undefined} />;
}
```

**Svelte**

```svelte title="App.svelte"
<script>
  import { onDestroy } from "svelte";
  import { timeline } from "@lumen-timeline/svelte";
  import "@lumen-timeline/timeline/style.css";
  import { editor, transport } from "./host.js";
  import { createTiles } from "./tiles.js";

  const waveforms = createTiles(["voice-a", "voice-b"]);
  onDestroy(() => waveforms.dispose());
</script>

<div {@attach timeline(() => ({ editor, transport, waveforms }))}></div>
```

**SolidJS**

```jsx title="App.jsx"
import { createSignal, onCleanup } from "solid-js";
import { createTimeline } from "@lumen-timeline/solid";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { createTiles } from "./tiles.js";

export function App() {
  const [element, setElement] = createSignal();
  const waveforms = createTiles(["voice-a", "voice-b"]);
  onCleanup(() => waveforms.dispose());
  createTimeline(element, () => ({ editor, transport, waveforms }));
  return <div ref={setElement} />;
}
```

**Vue**

```vue title="App.vue"
<script setup>
import { onUnmounted } from "vue";
import { Timeline } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";
import { editor, transport } from "./host.js";
import { createTiles } from "./tiles.js";

const waveforms = createTiles(["voice-a", "voice-b"]);
onUnmounted(() => waveforms.dispose());
</script>

<template>
  <Timeline :editor="editor" :transport="transport" :waveforms="waveforms" />
</template>
```

<!-- /framework-tabs -->

## Sources

A source is `{ version, sampleRate, length, read(start, end) }` for one asset stream. `read` returns samples from `start` to `end` (or a promise); tiles copy into owned transferable scratch buffers, so views into playing buffers are safe. Unreturned samples count as absent. `bufferPeakSource(buffer, { channel, version })` wraps one `AudioBuffer` channel. Optional `overview` (min/max pairs from `buildPeakOverview(samples, samplesPerPair)`) lets columns ≥ `samplesPerPair` wide draw with zero reads. [Long media](long-media.md#waveforms-of-long-streams)

- **Versions.** Tiles stay valid while `version`, `sampleRate`, and `length` match. Bump `version` when samples change to drop old tiles and late worker replies. `invalidate(assetId)` drops tiles without changing `version` and notifies listeners.
- **Growing streams.** If `length` grows under the same `version` (e.g., live recording), completed tiles stay; only the partial last tile rebuilds, dropping any in-flight build for it. A newer source object with equal `version` and `length` replaces the old one so a fuller `overview` draws immediately. Shrinking `length` resets the asset.
- **Failures.** A throwing or rejecting `read` records `diagnostics().error` and stops retrying those tiles until invalidated.

## Tiles

Each tile covers 65,536 samples at six levels: 16, 64, 256, 1,024, 4,096, and 16,384 samples/bucket. Each source also keeps a 21-pair (168 B) summary per built tile: the two coarsest levels plus one overview pair.

- **Pairs.** Min/max of finite samples per bucket (last bucket partial). NaN and infinities are skipped; `-0` reads as `0`.
- **Columns.** `peaks(request)` returns `buckets` equal columns over a tick range using the coarsest level ≤ column width. Columns ≥ 4,096 samples read the summary; columns wider than a tile read its overview pairs. Out-of-bounds, empty, or unbuilt columns return `NaN` (undrawn).
- **Builds.** Missing tiles queue for build. Same-task requests (e.g., one paint) run first; tiles unused for 120 paints expire. Contiguous same-stream tiles batch up to 16 per batch, 2 batches in flight. Each completed batch notifies listeners once per asset ID to repaint matching tracks.
- **Budget.** LRU eviction enforces `cacheBytes` (default 64 MiB), sparing tiles drawn in the current paint. Summaries are never evicted. Tiles requested only by zoomed-out columns are summarized without retention so zooming out never evicts close-up tiles.

## Compute

- **Worker.** Module worker `peak-worker.js` starts on the first batch. Pass `worker` to customize startup (e.g., bundler import) or `null` for main-thread builds.
- **Rust SIMD.** Batches ≥ `wasmFrom` samples (default 4,096) use `packages/media/wasm/peaks.rs` (Rust 1.100.0); smaller batches use JS, returning identical bits. Main-thread slices share the cutoff (less than half the time per tile). `wasm: false` forces JS everywhere. [The shipping kernel](clock-and-wasm.md#the-shipping-kernel)
- **Fallbacks.** Failed module load or memory growth drops the worker to JS. Failed/crashed worker or invalid reply drops to the main thread (one tile/step, yielding every 4 ms, stopping on source change). If WASM fails there too (e.g., CSP missing `wasm-unsafe-eval`), it falls back to JS and records both reasons.

`diagnostics()` reports build location, last-batch kernel, batches per kernel, held tiles/bytes, pending/evicted/stale counts, fallback reason, and last read error. `idle()` resolves once queues empty; `dispose()` stops the worker.

## Checks

`npm test` runs `packages/media/test/tiles.test.ts`:

- columns vs direct bucket reduction at every level and overview (before, inside, past end);
- JS/WASM cutoff, scratch buffer transfer, and bit-identical columns;
- stale version results discarded and new samples drawn;
- budget eviction sparing current paint; zero-read overview hits;
- zoomed-out-only tiles summarized without retention; summary levels served from summary;
- worker start/run/batch failure and module load failure, each with fallback reason;
- notifications, invalidation, short/failing reads, unknown sources, and disposal.

`npm run verify:peaks` (run in CI) compares worker vs main-thread and Rust SIMD vs JS outputs bit for bit in the browser, and checks that a blocked worker leaves the main thread on SIMD. `npm run verify:waveforms` blocks the peak worker from load and mid-run in separate pages, verifying main-thread drawing, preserved viewport/selection, and `fallback`. Pass `firefox` or `webkit` to `node examples/vanilla/verify-peaks.mjs` for other engines.
