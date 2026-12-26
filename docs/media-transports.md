# Media transports

`@lumen-timeline/media` runs core audio plans on Web Audio and exposes a project-tick transport. Importing it acquires no browser resources.

`createVideoTransport` syncs playback to a reference `<video>` clock. Create it after the element mounts, expose `editor` and `transport` via wrapper context, and dispose on unmount. Each tab is a standalone file importing from [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration) (`editor`, `AudioContext`, `catalog`, `resolveBuffer`).

<!-- framework-tabs -->

**Vanilla**

```js title="player.js"
import { createVideoTransport } from "@lumen-timeline/media";
import { mountTimeline } from "@lumen-timeline/timeline";
import "@lumen-timeline/timeline/style.css";
import { catalog, context, editor, resolveBuffer } from "./host.js";

// The page holds <video src="/media/reference.webm" muted></video> and <div id="timeline"></div>.
export const transport = createVideoTransport({
  video: document.querySelector("video"),
  context,
  output: context.destination,
  editor,
  catalog,
  resolveBuffer,
  onError: (error) => console.warn(error),
});
export const view = mountTimeline(document.querySelector("#timeline"), { editor, transport });

// To tear down: view.dispose(), then transport.dispose().
```

**React**

```jsx title="VideoEditor.jsx"
import { useEffect, useRef, useState } from "react";
import { createVideoTransport } from "@lumen-timeline/media";
import { Timeline, TimelineProvider } from "@lumen-timeline/react";
import "@lumen-timeline/timeline/style.css";
import { catalog, context, editor, resolveBuffer } from "./host.js";

export function VideoEditor({ children }) {
  const video = useRef(null);
  const [transport, setTransport] = useState(null);
  useEffect(() => {
    const created = createVideoTransport({
      video: video.current,
      context,
      output: context.destination,
      editor,
      catalog,
      resolveBuffer,
      onError: (error) => console.warn(error),
    });
    setTransport(created);
    return () => created.dispose();
  }, []);
  return (
    <>
      <video ref={video} src="/media/reference.webm" muted />
      {transport && (
        <TimelineProvider editor={editor} transport={transport}>
          <Timeline editor={editor} transport={transport} />
          {children}
        </TimelineProvider>
      )}
    </>
  );
}
```

**Svelte**

```svelte title="VideoEditor.svelte"
<script>
  import { createVideoTransport } from "@lumen-timeline/media";
  import { setTimelineContext, timeline } from "@lumen-timeline/svelte";
  import "@lumen-timeline/timeline/style.css";
  import { catalog, context, editor, resolveBuffer } from "./host.js";

  const { children } = $props();
  let video = $state();
  let transport = $state.raw(null);
  // Panels inside read the editor and the transport from here.
  setTimelineContext({
    editor,
    get transport() {
      return transport;
    },
  });
  $effect(() => {
    const created = createVideoTransport({
      video,
      context,
      output: context.destination,
      editor,
      catalog,
      resolveBuffer,
      onError: (error) => console.warn(error),
    });
    transport = created;
    return () => created.dispose();
  });
</script>

<video bind:this={video} src="/media/reference.webm" muted></video>
{#if transport}
  <div {@attach timeline(() => ({ editor, transport }))}></div>
  {@render children?.()}
{/if}
```

**SolidJS**

```jsx title="VideoEditor.jsx"
import { createEffect, createSignal, Show } from "solid-js";
import { createVideoTransport } from "@lumen-timeline/media";
import { createTimeline, TimelineContext } from "@lumen-timeline/solid";
import "@lumen-timeline/timeline/style.css";
import { catalog, context, editor, resolveBuffer } from "./host.js";

export function VideoEditor(props) {
  const [video, setVideo] = createSignal();
  const [transport, setTransport] = createSignal();
  const [element, setElement] = createSignal();
  createEffect(video, (node) => {
    if (!node) return;
    const created = createVideoTransport({
      video: node,
      context,
      output: context.destination,
      editor,
      catalog,
      resolveBuffer,
      onError: (error) => console.warn(error),
    });
    setTransport(created);
    return () => created.dispose();
  });
  createTimeline(element, () => ({ editor, transport: transport() }));
  return (
    <>
      <video ref={setVideo} src="/media/reference.webm" muted />
      <Show when={transport()}>
        <TimelineContext value={{ editor, transport: transport() }}>
          <div ref={setElement} />
          {props.children}
        </TimelineContext>
      </Show>
    </>
  );
}
```

**Vue**

```vue title="VideoEditor.vue"
<script setup>
import { onMounted, onUnmounted, shallowRef, useTemplateRef } from "vue";
import { createVideoTransport } from "@lumen-timeline/media";
import { provideTimeline, Timeline } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";
import { catalog, context, editor, resolveBuffer } from "./host.js";

const video = useTemplateRef("video");
const transport = shallowRef(null);
// Panels in the slot read the editor and the transport from here.
provideTimeline(() => ({ editor, transport: transport.value }));
onMounted(() => {
  transport.value = createVideoTransport({
    video: video.value,
    context,
    output: context.destination,
    editor,
    catalog,
    resolveBuffer,
    onError: (error) => console.warn(error),
  });
});
onUnmounted(() => transport.value?.dispose());
</script>

<template>
  <video ref="video" src="/media/reference.webm" muted />
  <template v-if="transport">
    <Timeline :editor="editor" :transport="transport" />
    <slot />
  </template>
</template>
```

<!-- /framework-tabs -->

Mute `<video>`; Web Audio plays project audio while the element supplies picture and clock.

`catalog` is a [stream catalog](playback-read-api.md) (`{ version, streams }`), where `streams[assetId][streamId]` lists decoded sample rate, asset version, and available samples. `resolveBuffer` supplies each voice's full decoded stream. For multi-hour assets, pass a chunk cache as `media` instead to read within a byte budget and load ahead. [Long media](long-media.md)

The video driver tracks frames via `requestVideoFrameCallback`, falling back to `requestAnimationFrame` with `video.currentTime` (and `context.currentTime` without `getOutputTimestamp`), handling native seeks, buffering, and clock reacquisition. A shared voice scheduler consumes its project-tick/context-time anchor and owns its planning timer, editor subscription, gain/source nodes, and abortable loads. Clip edits keep unrelated reservations and the active generation; live track mix edits (`mute`, `solo`, `gain`) reconcile active voices immediately; clock discontinuities invalidate the generation.

Methods (integer project-tick seeks): `snapshot()`, `subscribe(listener)`, [`play(options)`](#play-to-a-stop), `pause()`, `seek(tick)`, `setPlaybackRate(rate)`, `setLoop(range)`, [`audition(request)`](#audition), `setCatalog(catalog)`, and `dispose()`. Both transports accept optional `trackOutput(trackId)` (per-track destination node, falling back to `output`) and `fadeOutSeconds` (linear ramp on cancel instead of hard-stop). Native seeks (controls or loops) emit `requestedTick` on `seeking` and the landing tick on `seeked`. WebKit sends no `playing` after buffered seeks, so playback resumes presenting frames on `seeked`. Advancing frames count as playing regardless of `readyState` (WebKit on GStreamer reports `HAVE_CURRENT_DATA` while playing post-seek); repeated stalled frames hold presentation until frames advance. `diagnostics(clipId)` reports generation, sample rate, opaque reservation identity, end sample, and booked node count. `playback()` reports seams, clock corrections, late starts, underruns, phase resets, latest phase error, and clock rate (on video, audio seconds per video second, [estimated from presented frames](long-media.md#timing)). A loop that reaches the end of the video continues from its start and stays `playing`. With `frameRate`, seeks target the frame midpoint and present the target tick. The experimental seconds-based API remains available to its original probes.

The host owns the editor, video element, `AudioContext`, output, and asset cache. `dispose()` detaches the driver and cancels work without pausing the element or closing the context. [Scheduling behavior and probes](incremental-playback.md)

### Without audio output

`play()` waits up to 1 s for `AudioContext` to run, then starts video anyway. Without an output device, Firefox keeps `resume()` pending; video and playhead advance, and voices join once the context runs. A denied `resume()` rejects `play()`.

## Audio-only editing

Run `npm run example:vanilla` and open **Audio workspace**: same timeline, selection, inspector, commands, and JSON save/reopen, separate storage key, no video, and a timing-source readout.

With no element required, [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration) creates one shared audio transport for the page. Component-owned transports follow the `VideoEditor` mount/dispose pattern.

```js title="host.js"
// Plays the editor's document through Web Audio. It lives as long as the page.
export const transport = createAudioTransport({ editor, context, catalog, resolveBuffer });
```

`output` defaults to `context.destination`.

`setPlaybackRate(rate)` accepts any positive rate (default `1`); `setLoop({ start, end } | null)` sets a half-open loop range, live during playback; a range ending at or before the playhead does not stop it. On play or active seek, the driver anchors the project tick one 128-frame quantum ahead of the rendering clock. The scheduler fills from the target tick (including in-progress sources), advances through silence, loops `loop.end` to `loop.start`, and stops at the exclusive sequence end (fixed project duration, or last clip end when implicit, including after undo/redo).

- **Presentation.** Snapshots expose `playing`, `presentedTick`, `requestedTick`, `status`, `precision`, `playbackRate`, and `loop`. Running precision is `output` via `getOutputTimestamp`, falling back to rendering time (`estimated`); stationary positions report `exact`. Unsubscribing or skipping frames never changes audio scheduling. [Web Audio output time](https://www.w3.org/TR/2021/REC-webaudio-20210617/#dom-audiocontext-getoutputtimestamp)
- **Play and pause.** Call `play()` from a user gesture. Empty sequences stay paused; replay from the end starts at `0`. `pause()` freezes the playhead and cancels voices. Denied `resume()` rejects `play()`.
- **Seek.** Safe integer ticks within the extent. Paused seeks return `arrived` immediately. Playing seeks expose `requestedTick` and coalesce same-turn calls: the latest resolves `arrived` at its anchor, earlier ones `superseded`. Seeking to the end stops there. Pause or seek during a pending start supersedes it; stale completions cannot book voices.
- **Interruption.** If the context stops running, freeze the playhead, invalidate reservations, and retain play intent for a fresh anchor on recovery. Pausing while interrupted keeps playback paused after recovery. Shrinking the extent behind playback clamps to the new end and stops.
- **Ownership.** Host owns context, editor, output node, and asset resolver. Pause and disposal leave other context users running. Disposal cancels pending loads, rejects pending operations, clears callbacks, and releases reservations; queued output-pipeline samples may still drain.

## Clip speed

A clip with [rate](headless-editing.md#clip-speed) ≠ 1 plays `rate` source seconds per timeline second, in one of two modes:

- **Varispeed** (default): plays source at `rate × playbackRate`, shifting pitch like tape. Needs only `resolveBuffer`.
- **Time-stretched** (with `stretch`): renders the audible source range to its timeline frame length, preserving pitch.

`@lumen-timeline/media/signalsmith` wraps [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) (MIT C++/WASM). Install beside `@lumen-timeline/media`:

```sh
npm install signalsmith-stretch
```

```js title="host.js"
import { createAudioTransport } from "@lumen-timeline/media";
import { createSignalsmithStretch } from "@lumen-timeline/media/signalsmith";

// One engine per page: it caches renderings for every transport that uses it.
export const stretcher = createSignalsmithStretch();
export const transport = createAudioTransport({
  editor,
  context,
  catalog,
  resolveBuffer,
  stretch: stretcher.stretch,
});
```

- **Rendering.** Each request runs in an `OfflineAudioContext` off the main thread, reading 0.1 s pre-roll (filling the analysis window) and 0.25 s context on each side. Three seconds of 48 kHz mono render in 25–105 ms in Chromium, Firefox, and WebKit. `resolveBuffer` must return a decoded `AudioBuffer`.
- **Cache.** LRU cache keyed by source buffer, range, and length (`cacheBytes`, default 64 MiB), shared across seeks, replays, and transports. `concurrency` (default 2) caps in-flight jobs; abandoned queued jobs skip execution. Use `cachedBytes()`, `clear()`, and `preset: "cheaper"` (trades quality for speed).
- **Loading.** Imports `signalsmith-stretch` on first render (override via `load`). Creates its AudioWorklet from a `blob:` URL, so CSP must allow `blob:` in `script-src` or `worker-src`.
- **Timing.** Voices wait for renders like late-decoding buffers; retiming mid-playback drops out for tens of milliseconds. Edits keeping audible range, rate, and take preserve the active voice.
- **Failures.** Errors or short renders report to `onError` with the clip span and fall back to varispeed.
- **Alignment.** `npm run verify:stretch` tests a 440 Hz tone and 5 ms bursts at rates 0.5, 0.8, 1.25, and 2 across all three engines (identical samples): pitch within 0.2%, bursts within 2.5 ms (~1 ms late average), exact output length. At rate 1.25, a 440 Hz line plays 550 Hz varispeed and 440 Hz stretched.

Custom stretchers (including server-side) implement `stretch(request, signal)` taking `{ span, buffer, sourceStart, sourceEnd, length }` (source samples; frame 0 plays at `span.audible.start`; `signal` aborts when unneeded). Return an `AudioBuffer` (or promise) of ≥ `length` frames at the span's sample rate.

## Play to a stop

`play({ until })` plays from the playhead and pauses at `until` on both transports (e.g., one line). Each tab is a standalone panel inside `VideoEditor`:

<!-- framework-tabs -->

**Vanilla**

```js title="play-line.js"
import { editor } from "./host.js";
import { transport } from "./player.js";

// The page holds <button id="play-line">Play line</button>.
document.querySelector("#play-line").addEventListener("click", async () => {
  const clip = editor.getSnapshot().clips.find((c) => c.id === "line-1");
  await transport.seek(clip.start);
  await transport.play({ until: clip.start + clip.duration });
});
```

**React**

```jsx title="PlayLine.jsx"
import { useTimelineContext } from "@lumen-timeline/react";

export function PlayLine({ clipId }) {
  const { editor, transport } = useTimelineContext();
  const play = async () => {
    const clip = editor.getSnapshot().clips.find((c) => c.id === clipId);
    await transport.seek(clip.start);
    await transport.play({ until: clip.start + clip.duration });
  };
  return <button onClick={play}>Play line</button>;
}
```

**Svelte**

```svelte title="PlayLine.svelte"
<script>
  import { getTimelineContext } from "@lumen-timeline/svelte";

  const { clipId } = $props();
  const { editor, transport } = getTimelineContext();
  async function play() {
    const clip = editor.getSnapshot().clips.find((c) => c.id === clipId);
    await transport.seek(clip.start);
    await transport.play({ until: clip.start + clip.duration });
  }
</script>

<button onclick={play}>Play line</button>
```

**SolidJS**

```jsx title="PlayLine.jsx"
import { useTimelineContext } from "@lumen-timeline/solid";

export function PlayLine(props) {
  const { editor, transport } = useTimelineContext();
  const play = async () => {
    const clip = editor.getSnapshot().clips.find((c) => c.id === props.clipId);
    await transport.seek(clip.start);
    await transport.play({ until: clip.start + clip.duration });
  };
  return <button onClick={play}>Play line</button>;
}
```

**Vue**

```vue title="PlayLine.vue"
<script setup>
import { useTimelineContext } from "@lumen-timeline/vue";

const { clipId } = defineProps(["clipId"]);
const timeline = useTimelineContext();
async function play() {
  const { editor, transport } = timeline.value;
  const clip = editor.getSnapshot().clips.find((c) => c.id === clipId);
  await transport.seek(clip.start);
  await transport.play({ until: clip.start + clip.duration });
}
</script>

<template>
  <button @click="play">Play line</button>
</template>
```

<!-- /framework-tabs -->

- **Exact end.** Voices stop at `until`'s output sample. Audio transport presents `until` in the same segment. Video pauses on the first frame at or past `until`, then seeks back to `until`.
- **While playing.** `play({ until })` moves the stop; `play()` clears it. Earlier stops truncate booked voices; later stops rebook from the presented tick like a seek.
- **What clears it.** Reaching `until`, `pause()`, `seek(tick)`, or `audition(request)`. Snapshots expose `until` (`null` when unset). Stops at or past sequence end stop at the end.
- **Validation.** `until` must be a safe integer past the start position (playhead, pending seek target, audition return tick, or `0` on replay from end); otherwise `play()` rejects with `RangeError` and changes nothing.

## Audition

`transport.audition({ clipId, takeId, mode })` previews a clip candidate without editing the project (both transports). Apply the take separately with `selectTake` during or after audition. Each tab is a standalone panel inside `VideoEditor`:

<!-- framework-tabs -->

**Vanilla**

```js title="audition.js"
import { commands } from "@lumen-timeline/core";
import { editor } from "./host.js";
import { transport } from "./player.js";

// The page holds <button id="audition">Audition Take 2</button>.
document.querySelector("#audition").addEventListener("click", async () => {
  const request = { clipId: "line-1", takeId: "take-b" };
  const result = await transport.audition({ ...request, mode: "isolated" });
  if (result === "finished") editor.dispatch(commands.selectTake(request));
});
```

**React**

```jsx title="Audition.jsx"
import { commands } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/react";

export function Audition({ clipId, takeId }) {
  const { editor, transport } = useTimelineContext();
  const audition = async () => {
    const result = await transport.audition({ clipId, takeId, mode: "isolated" });
    if (result === "finished") editor.dispatch(commands.selectTake({ clipId, takeId }));
  };
  return <button onClick={audition}>Audition {takeId}</button>;
}
```

**Svelte**

```svelte title="Audition.svelte"
<script>
  import { commands } from "@lumen-timeline/core";
  import { getTimelineContext } from "@lumen-timeline/svelte";

  const { clipId, takeId } = $props();
  const { editor, transport } = getTimelineContext();
  async function audition() {
    const result = await transport.audition({ clipId, takeId, mode: "isolated" });
    if (result === "finished") editor.dispatch(commands.selectTake({ clipId, takeId }));
  }
</script>

<button onclick={audition}>Audition {takeId}</button>
```

**SolidJS**

```jsx title="Audition.jsx"
import { commands } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/solid";

export function Audition(props) {
  const { editor, transport } = useTimelineContext();
  const audition = async () => {
    const request = { clipId: props.clipId, takeId: props.takeId };
    const result = await transport.audition({ ...request, mode: "isolated" });
    if (result === "finished") editor.dispatch(commands.selectTake(request));
  };
  return <button onClick={audition}>Audition {props.takeId}</button>;
}
```

**Vue**

```vue title="Audition.vue"
<script setup>
import { commands } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/vue";

const { clipId, takeId } = defineProps(["clipId", "takeId"]);
const timeline = useTimelineContext();
async function audition() {
  const { editor, transport } = timeline.value;
  const result = await transport.audition({ clipId, takeId, mode: "isolated" });
  if (result === "finished") editor.dispatch(commands.selectTake({ clipId, takeId }));
}
</script>

<template>
  <button @click="audition">Audition {{ takeId }}</button>
</template>
```

<!-- /framework-tabs -->

- **What plays.** Pauses project playback, saves the playhead, and plays the clip's range start-to-end. `mix` plays the candidate with the project; `isolated` solos it at track gain (ignoring mute/solo elsewhere). `takeId: null` plays the mix with the clip silent. All voices stop at clip end.
- **Ending.** Resolves `finished` at clip end and returns paused to the saved tick. `cancelAudition()` and `pause()` resolve `cancelled` and return there. `play()` returns and plays the project; `seek(tick)` cancels toward its target. A newer audition cancels the current one and keeps its return tick.
- **Edits.** Removing the clip, moving its edges, or removing the auditioned take cancels the audition. Other edits (applying the take, relabeling, reordering candidates) keep it playing and replan.
- **State.** Snapshots carry `audition` (`clipId`, `takeId`, `mode`, `range`, `returnTick`) or `null`. Audio reports `starting`, then `playing`. Entry and exit each start a [segment](#marker-crossings) (reported as seeks to crossing watchers); check `transport.snapshot().audition` to ignore them.
- **Failures.** Unknown clip rejects with `EditError` (`missing-clip`), unlisted take with `missing-take`, malformed request with `TypeError`—all leave playback unchanged. Denied `resume()` rejects and restores position. Audio context interruption cancels a playing audition; disposal rejects pending ones.
- **Video.** Pauses, seeks to clip start, and plays. First frame at or past clip end (or `ended`) finishes the audition and seeks back before resolving.

`npm test` covers both modes, all exit paths, cancelling vs non-cancelling edits, and video seek order. `npm run verify:pcm` compares 4,096 frames of mix and isolated auditions at 44.1 and 48 kHz in native offline graphs against sample-index oracles, including the clip-end cut.

## Marker crossings

`watchMarkerCrossings(editor, transport, listener)` (`@lumen-timeline/core`) reports markers crossed during playback (e.g., chapter titles or active dubbing lines). Stop the watcher before disposing the transport. Each tab is a standalone panel inside `VideoEditor`:

<!-- framework-tabs -->

**Vanilla**

```js title="chapter.js"
import { watchMarkerCrossings } from "@lumen-timeline/core";
import { editor } from "./host.js";
import { transport } from "./player.js";

// The page holds <output id="chapter"></output>.
const chapter = document.querySelector("#chapter");
export const stop = watchMarkerCrossings(editor, transport, ({ markers }) => {
  chapter.textContent = markers.at(-1).label ?? "";
});
```

**React**

```jsx title="Chapter.jsx"
import { useEffect, useState } from "react";
import { watchMarkerCrossings } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/react";

export function Chapter() {
  const { editor, transport } = useTimelineContext();
  const [chapter, setChapter] = useState("");
  useEffect(() => {
    const stop = watchMarkerCrossings(editor, transport, ({ markers }) =>
      setChapter(markers.at(-1).label ?? ""),
    );
    return () => void stop();
  }, [editor, transport]);
  return <output>{chapter}</output>;
}
```

**Svelte**

```svelte title="Chapter.svelte"
<script>
  import { watchMarkerCrossings } from "@lumen-timeline/core";
  import { getTimelineContext } from "@lumen-timeline/svelte";

  const { editor, transport } = getTimelineContext();
  let chapter = $state("");
  $effect(() => {
    const stop = watchMarkerCrossings(editor, transport, ({ markers }) => {
      chapter = markers.at(-1).label ?? "";
    });
    return () => void stop();
  });
</script>

<output>{chapter}</output>
```

**SolidJS**

```jsx title="Chapter.jsx"
import { createSignal, onCleanup } from "solid-js";
import { watchMarkerCrossings } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/solid";

export function Chapter() {
  const { editor, transport } = useTimelineContext();
  const [chapter, setChapter] = createSignal("");
  const stop = watchMarkerCrossings(editor, transport, ({ markers }) =>
    setChapter(markers.at(-1).label ?? ""),
  );
  onCleanup(() => void stop());
  return <output>{chapter()}</output>;
}
```

**Vue**

```vue title="Chapter.vue"
<script setup>
import { onUnmounted, ref } from "vue";
import { watchMarkerCrossings } from "@lumen-timeline/core";
import { useTimelineContext } from "@lumen-timeline/vue";

const { editor, transport } = useTimelineContext().value;
const chapter = ref("");
const stop = watchMarkerCrossings(editor, transport, ({ markers }) => {
  chapter.value = markers.at(-1).label ?? "";
});
onUnmounted(() => void stop());
</script>

<template>
  <output>{{ chapter }}</output>
</template>
```

<!-- /framework-tabs -->

- **Order.** Reports markers matching `after < start <= through` in snapshot order from the editor's current revision, so markers added ahead trigger and removed ones do not. Exact hits fire once, including at sequence end.
- **Segments.** Snapshots carry `segment` and `segmentStart`. Playback advances `presentedTick` within a segment; seeks, replay from end, native video seeks, and extent shrinking start a new segment. New segments count from `segmentStart`, skipping jumped-over and destination markers. First audio-seek observations slightly past target still count markers between target and that observation.
- **Other players.** Any `PresentationSource` exposing `presentedTick`, `segment`, and `segmentStart` works.
- **Lifetime.** Returns a stop function returning whether the watch was active. Stop before disposing the transport. Listener errors go to `reportError` without ending the watch.

### Reproduce the audio-only checks

`npm test` covers clock races, interruption/recovery, `seek-race.test.ts` (100 seeks with stalled buffers, loop/take changes, only current generation sounds), source offsets, shared-context isolation, gaps, end/replay, and extent changes. `npm run verify:pcm` runs native `OfflineAudioContext` graphs at 44.1 and 48 kHz: 2,304 samples for audio-only (adjoining windows, silence, overlapping music, mid-schedule dialogue edit) and 6,144 combined.

`npm run verify:audio` checks the audio-only route in Chromium (or `node examples/vanilla/verify-audio.mjs firefox` / `node examples/vanilla/verify-audio.mjs webkit` with Playwright browsers): 10 s playback at fixed viewport, zero extra static paints or history entries, 100 rapid seeks, pointer/keyboard edits, music continuity, JSON reload, **Last marker** tracking across markers and seeks, normal output timestamp, and forced estimated-clock fallback.
