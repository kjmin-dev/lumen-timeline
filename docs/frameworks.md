# Framework wrappers

Wrappers mount the `mountTimeline` view and expose editor and transport state to framework components. The host creates, passes, and disposes both instances (see [vanilla example](vanilla-timeline.md)). Design and checks live in the [plan](plans/framework-wrappers.md).

| Package                  | Framework peer    | Tested with                                                                                      |
| ------------------------ | ----------------- | ------------------------------------------------------------------------------------------------ |
| `@lumen-timeline/react`  | `react` ^19.0.0   | React 19.3.1                                                                                     |
| `@lumen-timeline/svelte` | `svelte` ^5.40.0  | Svelte 5.59.1 with vite-plugin-svelte 7.3.1                                                      |
| `@lumen-timeline/solid`  | `solid-js` ^2.0.0 | SolidJS 2.0.3 with vite-plugin-solid 3.0.0-next.27 and babel-preset-solid 2.0.0-rc.2 for its JSX |
| `@lumen-timeline/vue`    | `vue` ^3.5.0      | Vue 3.5.46 with @vitejs/plugin-vue 6.0.11                                                        |

Packages compile to plain JavaScript with no JSX or template compiler.

Shared rules:

- **After client mount.** Mounts once the framework attaches its element, never on the server. SSR renders the element and panels with no view and no subscriptions.
- **Options.** Options (`chrome`, `theme`, `layout`, `labels`, `readOnly`, `shortcuts`, `formatTime`, `gridSpacing`, `clipStyle`, `renderTrackHeader`, `renderOverlay`, `events`, `edgeMode`, `followPlayhead`, `snap`, `waveforms`, `pixelsPerSecond`, `startTick`) reach [`view.update`](vanilla-timeline.md), which skips equal values—inline object literals are free. Changing `editor`, `transport`, `renderer`, or `streams` disposes and remounts the view, so keep `streams` stable rather than creating it inline. `pixelsPerSecond`, `startTick`, and `edgeMode` apply only when changed by the host, preserving user pan, zoom, and edge mode.
- **Fields.** Selectors read editor [watched state](headless-editing.md#watching-state) (`{ snapshot, selection, history }`) or the transport snapshot, updating only when `Object.is` or a custom comparator (such as `shallowEqual` from `@lumen-timeline/core`) detects a change. Editor-only panels stay idle during playback.
- **Unmount.** Releases DOM, observers, animation-frame callbacks, GPU context, and all view/selector subscriptions. Leaves editor document, selection, and history untouched.

## React

```jsx
import { useRef } from "react";
import { TICKS_PER_SECOND as hz, shallowEqual } from "@lumen-timeline/core";
import {
  Timeline,
  TimelineProvider,
  useEditorSelector,
  useTimelineContext,
  useTransportSelector,
} from "@lumen-timeline/react";
import "@lumen-timeline/timeline/style.css";

function TakeInspector() {
  const { editor } = useTimelineContext();
  const clip = useEditorSelector(
    editor,
    ({ snapshot, selection }) => {
      const found = snapshot.clips.find((c) => c.id === selection.at(-1));
      return found ? { id: found.id, name: found.name, take: found.activeTakeId } : null;
    },
    shallowEqual,
  );
  return <aside>{clip ? `${clip.name}: ${clip.take}` : "No clip selected"}</aside>;
}

function Clock() {
  const { transport } = useTimelineContext();
  const tenths = useTransportSelector(transport, (s) => Math.floor(s.presentedTick / (hz / 10)));
  return <output>{(tenths / 10).toFixed(1)} s</output>;
}

export function Workspace({ editor, transport, tiles }) {
  const view = useRef(null);
  return (
    <TimelineProvider editor={editor} transport={transport}>
      <Clock />
      <Timeline
        editor={editor}
        transport={transport}
        waveforms={tiles}
        snap={{ gridTicks: hz / 10 }}
        ref={view}
      />
      <TakeInspector />
    </TimelineProvider>
  );
}
```

- **`<Timeline {...options}>`** renders a `div` and mounts the view in a layout effect. Accepts every `mountTimeline` option plus `className` and `style`. `ref` receives `TimelineView` (`reveal`, `setViewport`, `pasteClips`), or `null` on disposal.
- **`useEditorSelector(editor, select, isEqual)`** subscribes via `useSyncExternalStore`. Inline selectors are safe; equal results keep the previous identity and skip re-renders.
- **`useTransportSelector(transport, select, isEqual)`** works the same for any `{ snapshot(), subscribe() }` source. Transports notify every playback frame, so select only what the panel shows.
- **`<TimelineProvider editor transport>`** / **`useTimelineContext()`** pass the host's editor and transport to descendants. `useTimelineContext` throws outside a provider.
- Under `StrictMode` in development, React mounts effects twice; the first view disposes before drawing.

## Svelte

```svelte
<script>
  import { shallowEqual } from "@lumen-timeline/core";
  import { editorSelector, setTimelineContext, timeline } from "@lumen-timeline/svelte";
  import "@lumen-timeline/timeline/style.css";

  const { editor, transport, tiles } = $props();
  let snap = $state({ gridTicks: 28224000 });
  let view = null;
  setTimelineContext({ editor, transport });
  const clip = editorSelector(
    editor,
    ({ snapshot, selection }) => {
      const found = snapshot.clips.find((c) => c.id === selection.at(-1));
      return found ? { name: found.name, take: found.activeTakeId } : null;
    },
    shallowEqual,
  );
</script>

<div {@attach timeline(() => ({ editor, transport, snap, waveforms: tiles, onview: (v) => (view = v) }))}></div>
<aside>{clip.current ? `${clip.current.name}: ${clip.current.take}` : "No clip selected"}</aside>
```

- **`{@attach timeline(() => options)}`** mounts the view on its element and disposes it on teardown. Pass an options function so reads track reactively: new `editor`, `transport`, `renderer`, or `streams` remounts; other changes update in place. `onview` receives the view, then `null` on disposal.
- **`editorSelector(editor, select, isEqual)`** returns `{ current }`. Reading `current` in markup, derived values, or effects subscribes until no effect reads it. Pass a function for `editor` to swap editors.
- **`transportSelector(transport, select, isEqual)`** does the same for a transport snapshot.
- **`setTimelineContext({ editor, transport })`** / **`getTimelineContext()`** share editor and transport during setup. Pass getter properties to swap them.
- Uses `$effect`, so it ships as `attach.svelte.js` under the `svelte` export condition for Vite to compile runes with the app's Svelte compiler.

## SolidJS

```jsx
import { createSignal } from "solid-js";
import { shallowEqual } from "@lumen-timeline/core";
import { createEditorSelector, createTimeline, TimelineContext } from "@lumen-timeline/solid";
import "@lumen-timeline/timeline/style.css";

export function Workspace(props) {
  const [element, setElement] = createSignal();
  const [snap] = createSignal({ gridTicks: 28224000 });
  const view = createTimeline(element, () => ({
    editor: props.editor,
    transport: props.transport,
    snap: snap(),
  }));
  const clip = createEditorSelector(
    () => props.editor,
    ({ snapshot, selection }) => {
      const found = snapshot.clips.find((c) => c.id === selection.at(-1));
      return found ? { name: found.name, take: found.activeTakeId } : null;
    },
    shallowEqual,
  );
  return (
    <TimelineContext value={{ editor: props.editor, transport: props.transport }}>
      <div ref={setElement} />
      <aside>{clip() ? `${clip().name}: ${clip().take}` : "No clip selected"}</aside>
    </TimelineContext>
  );
}
```

- **`createTimeline(element, options)`** mounts into `element` after render settles and disposes with its owner. Pass a signal for `element` (setter as `ref`) and an accessor for `options`. Returns a view accessor (`undefined` until mount).
- **`createEditorSelector(editor, select, isEqual)`** returns a field accessor. Subscribes from first effect run until owner disposal. Pass an accessor for `editor` to swap editors.
- **`createTransportSelector(transport, select, isEqual)`** does the same for a transport snapshot.
- **`<TimelineContext value={{ editor, transport }}>`** / **`useTimelineContext()`** share editor and transport. Pass getter properties to swap them. `useTimelineContext` throws outside a provider.
- Ships without JSX (SolidJS 2's JSX compiler was `next`-only when tested); apps compile their own.

## Vue

```vue
<script setup>
import { computed, useTemplateRef } from "vue";
import { shallowEqual } from "@lumen-timeline/core";
import { provideTimeline, Timeline, useEditorSelector } from "@lumen-timeline/vue";
import "@lumen-timeline/timeline/style.css";

const { editor, transport, tiles } = defineProps(["editor", "transport", "tiles"]);
provideTimeline({ editor, transport });
const timeline = useTemplateRef("timeline");
const clip = useEditorSelector(
  editor,
  ({ snapshot, selection }) => {
    const found = snapshot.clips.find((c) => c.id === selection.at(-1));
    return found ? { name: found.name, take: found.activeTakeId } : null;
  },
  shallowEqual,
);
</script>

<template>
  <Timeline ref="timeline" :editor="editor" :transport="transport" :waveforms="tiles" />
  <aside>{{ clip ? `${clip.name}: ${clip.take}` : "No clip selected" }}</aside>
</template>
```

- **`<Timeline v-bind="options">`** renders a `div` and mounts on mount. `class` and `style` fall through to the `div`. Template ref exposes `view` (`TimelineView | null`). Raw props keep an editor inside a deep `ref` unwrapped.
- **`useEditorSelector(editor, select, isEqual)`** returns a read-only shallow ref. Subscribes from mount to unmount inside components, or from call to scope end elsewhere. Accepts a ref or getter for `editor`.
- **`useTransportSelector(transport, select, isEqual)`** does the same for a transport snapshot.
- **`provideTimeline(value)`** / **`useTimelineContext()`** share editor and transport. `value` may be a ref or getter. `useTimelineContext` returns a computed ref and throws outside a provider.

## Consumers and checks

`examples/frameworks` holds vanilla and framework consumers sharing `shared/browser.mjs`: two editor/transport pairs over a 40-second project with candidate takes, synthesized Web Audio sources, and waveform tiles. Each page renders the timeline, a take inspector (candidate-take buttons), and a clock. `npm run build:consumers` writes Vite production builds to `examples/frameworks/dist`, resolving packages via public `exports`.

`npm run verify:wrappers` builds the consumers and runs [wrapper acceptance tests](../ROADMAP.md#wrapper-acceptance-tests) in Chromium (1,280 × 800 CSS px, DPR 2, WebGL2). An init script counts pending animation-frame callbacks, resize observers, live WebGL2 contexts, and created audio nodes; the host counts subscriptions to editors, transports, and waveform tiles.

1. **Lifecycle.** Repeat five times: mount, change every option, verify view and element identity stay unchanged, unmount, and verify all counts return to baseline. Swap to the second editor/transport and back, then to Canvas 2D and back. After unmounting panels too, only transports' editor subscriptions remain, editor edits/history still work, and zero audio nodes exist. Framework consumers also run this check in development builds (React under `StrictMode`); no consumer may print a warning.
2. **Steady playback.** With a clip selected, 10 s of playback trigger zero take-inspector updates, zero geometry uploads, and zero layouts, while the clock updates ~100 times.
3. **Replay.** Seek on ruler, pointer-trim clip end, split at playhead with `S`, undo with Control-Z, select another clip, and choose its third take. Snapshot, selection, active takes, playhead, history depths, planned audio spans, and 476 hit tests must match vanilla.
4. **Isolation.** Vanilla bundles no framework or wrapper; each wrapper bundles only its own.
5. **Server rendering.** Node renders each server entry with no DOM globals: timeline element and inspector present, zero views, zero subscriptions.

CI runs with `LUMEN_SOFTWARE_GPU=1` (WebGL2 on SwiftShader).

`npm run verify:docs-examples` builds every framework tab beside `host.js` (from Getting started) with Vite in development mode and opens it in Chromium. Checks timeline mount, button actions, inspector selection tracking, and clean unmount; any build or page warning fails.

## Benchmark

`npm run bench:wrappers` compares production builds against vanilla in Google Chrome (1,280 × 800 CSS px, DPR 2, WebGL2). Runs open consumers in rotated order and replay a 20-second trace with playback: 8 s pan/zoom, then pointer drags to select, preview-move, and commit a clip. Records main-thread frame work until frame tasks finish, missed refreshes, and pointer-move-to-frame-end latency. `--write` saves medians and raw runs to `docs/measurements/wrappers.json`. A wrapper is within variation when its median sits no further above vanilla's than vanilla's run spread or Chrome's 0.1 ms clock resolution.

Five runs on Apple M2 Pro, Chrome 157 (medians ± spread):

| Consumer | Frame work p50 | Frame work p95 | Pointer to frame end p95 | Missed refreshes |
| -------- | -------------- | -------------- | ------------------------ | ---------------- |
| Vanilla  | 0.6 ms         | 1.3 ± 0.7 ms   | 16.8 ± 0.9 ms            | 0.00 ± 0.08%     |
| React    | 0.7 ms         | 1.7 ± 1.2 ms   | 17.2 ± 0.4 ms            | 0.00%            |
| Svelte   | 0.6 ms         | 1.3 ± 0.7 ms   | 17.1 ± 0.7 ms            | 0.00 ± 0.08%     |
| SolidJS  | 0.6 ms         | 1.3 ± 1.2 ms   | 17.1 ± 0.3 ms            | 0.00%            |
| Vue      | 0.6 ms         | 1.2 ± 0.9 ms   | 17.0 ± 0.4 ms            | 0.00%            |

Every wrapper falls within vanilla's variation; pointer moves land in the next frame (~16.7 ms at 60 Hz). React has the highest p95 frame work (+0.4 ms above vanilla's median, inside vanilla's 0.7 ms spread). CI on `main` runs a short Canvas 2D smoke pass; published figures come from real hardware.
