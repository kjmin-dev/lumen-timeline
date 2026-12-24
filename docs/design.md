# Lumen Timeline design

Lumen Timeline provides a shared time axis for media playback, clip editing, and time-based metadata—under an existing player or inside a full workspace. V1 targets one reference video with multiple audio tracks, plus audio-only sequences. Module ownership, transaction, and scheduling contracts live in [core implementation architecture](core-architecture.md); example API names and performance budgets remain proposals.

## Reference workflows

The dubbing studio layout (from the Hudson AI Studio tour) decouples script selection from the playhead so translators can edit one line while playback crosses another.

```text
+-----------------------------------------------------------------------+
| Project / language pair                                  Save  Export |
+------------------------+----------------------------------------------+
| Video preview          | Lines                                        |
|                        | Speaker / time range / line actions          |
|                        | Source text         | Translation / direction |
+------------------------+----------------------------------+-----------+
| Edit tools       Transport       Time display       Zoom  | Clip takes|
+----------------+------------------------------------------+           |
| Track headers  | Ruler and playhead                       | Audition  |
| Reference stem | Continuous waveform                      | Apply     |
| Speaker track  | [Line A]              [Line B]           | Generate  |
+----------------+------------------------------------------+-----------+
```

- Desktop: give ~1/3 of the upper area to video; keep timeline height adjustable. Narrow screens: move script and takes into tabs on the same editor instance.
- Single click selects and reveals a clip across script, timeline, and take panels. Line play seeks to a line and stops at its end; normal playback starts at the playhead. Playing-line highlight is independent of keyboard focus.
- Auditioning a take pauses playback, saves the playhead, previews one candidate in the clip slot, and restores position on finish. Applying commits one undoable edit.
- Host owns project header, language switcher, generation service, and export destination. Timeline supplies editable tracks, references, selection, time display, transport, and commands, each usable individually by host panels.

The second reference app is a podcast editor: audio output clock, overlapping host and guest tracks, background music, chapter markers, and a gain inspector. Both apps build from public exports. Existing-player review tools need only the player adapter, regions, and a status field.

## Packages and ownership

Core, media, and timeline use strict TypeScript with no type assertions. tsrs type-checks and emits ES modules with declarations for JS and TS hosts. Media accepts structural host interfaces (e.g., `AudioContextLike`) satisfied by DOM objects. Core runs headless in Node with a fake clock; browser resources attach only on explicit view mount or media attachment.

| Proposed package                                                                                  | Responsibility                                                                                                        |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `@lumen-timeline/core`                                                                            | Project model, time conversions, track queries, commands, history, editor session, transport state, playback planner. |
| `@lumen-timeline/media`                                                                           | HTML media adapters, plan execution, Web Audio scheduling/mixing, asset resolution, waveform workers.                 |
| `@lumen-timeline/timeline`                                                                        | Shared DOM mount, layout, hit testing, accessibility, interaction tools, rendering backends.                          |
| `@lumen-timeline/react`, `@lumen-timeline/svelte`, `@lumen-timeline/solid`, `@lumen-timeline/vue` | Framework lifecycle, editor handles, selection subscriptions, panel composition over the same mounted view.           |
| Dubbing and podcast examples                                                                      | App layouts, fields, actions, fixtures, persistence adapters.                                                         |

| State            | Owner and lifetime                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Project document | Tracks, placements, asset refs, active takes, mix settings, saved markers, extensions. Committed edits increment revision.        |
| Editor session   | Selected clip IDs, active tool, viewport, snapping, panel sizes, drag previews. Hosts may save per-user preferences separately.   |
| Transport        | Playback intent, actual state, requested/presented positions, rate, loop range, clock generation.                                 |
| Derived data     | Visible geometry, active clips, waveform tiles, decoded samples, GPU buffers. Rebuilt from document, session, and asset versions. |

### Framework wrapper contract

Wrappers mount the same imperative view after client mount, forward option changes, pass editor and transport to host panels, and dispose view and subscriptions on unmount. Hosts create and own editor and transport lifetime so a timeline and minimap can share one transport and undo history. [Framework wrappers](frameworks.md)

The view subscribes directly to transport frames and owns pointer previews and drawing. Inspectors subscribe to specific fields (e.g., selected clip ID, active take ID). Frame ticks never edit the project; waveform buffers and full clip collections stay in the engine. Bindings: React cached external-store snapshot, Svelte component subscription with teardown, SolidJS per-value signal, Vue shallow ref. [React external stores](https://react.dev/reference/react/useSyncExternalStore) · [Svelte lifecycle](https://svelte.dev/docs/svelte/lifecycle-hooks) · [SolidJS signals](https://docs.solidjs.com/tutorial/signals/) · [Vue external state](https://vuejs.org/guide/extras/reactivity-in-depth.html#integration-with-external-state-systems) · [Wrapper acceptance tests](../ROADMAP.md#wrapper-acceptance-tests)

## Time and project format

- Store project positions as integer ticks at 282,240,000 ticks/s: 48 kHz sample = 5,880, 44.1 kHz = 6,400, 30000/1001 fps frame = 9,417,408. Seven days fit in JS safe integers and round-trip through JSON. Use exact rational intermediates when multiplication could overflow.
- Keep native source units: audio uses sample index + sample rate; video uses PTS + time base. Round absolute boundaries once and share the converted edge across both halves of a split.
- Display ms, frame counts, or SMPTE timecode. Store display frame rate as a fraction; distinguish drop-frame and non-drop-frame for 29.97 and 59.94 fps. On VFR sources, the ruler follows display rate while the adapter reports actual source PTS.
- Clips and regions are half-open `[start, end)` with positive duration. Reference-video sequences end at video duration; audio-only sequences derive extent from the last clip, marker, or region. Point markers may sit at the end.
- Ruler derives from viewport, playhead from transport, markers/regions from document. Forward playback emits crossed markers in `(previous, current]` order; seeks recompute active regions at the destination.

| Record               | Contents                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project and sequence | Schema version, ID, time base, display rate, track order, optional reference video, assets, takes, markers, extension entities. One sequence per project in v1.                     |
| Track                | ID, kind, accepted clip kinds, overlap policy, lock, name, gain, mute, solo.                                                                                                        |
| Clip                 | ID, track ID, kind, start, duration, content offset (`contentIn`), optional rate, optional candidate take IDs (`takeIds`) and active take, extensions.                              |
| Take                 | Asset and stream IDs, source position in project ticks at content time 0, optional label, source take copied from, extensions. Shared via clip ID lists; unreferenced until pruned. |
| Asset                | Stable ID, content version, host locator, streams, duration, original time units. Signed URLs, blobs, and decoded buffers resolve at runtime.                                       |
| Marker and region    | Stable ID, point or interval, label, color, optional extensions.                                                                                                                    |
| Extension            | `extensions[namespace] = { version, data }` on the owning entity. Text or review cues can exist without a take.                                                                     |

Every candidate—recording, generation, import, or vendor delivery—is a take in the API; hosts may label them versions, variations, or alternates. Provenance, ratings, and review state live in take extensions or entity data.

Unit-speed clips map `contentTime = contentIn + (projectTime - start)`. With a rate, `contentTime = contentIn + round((projectTime - start) × rate)`, covering `duration × rate` of media. Convert content time to source units and add the active take's `sourceAtContentZero`. Play only the intersection with available samples: short takes leave silence, long takes clip at the boundary, and negative source origins delay the first audible sample. [OpenTimelineIO time ranges](https://opentimelineio.readthedocs.io/en/latest/tutorials/time-ranges.html)

## Editing commands

| Command                | Result                                                                                                                                                                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Move                   | Change start and optionally track; keep `contentIn` and duration. Validate kind, locks, overlap, and sequence bounds for the whole selection before commit.                                                                                                                                        |
| Trim left by Δ         | Add Δ to start and `contentIn`; subtract Δ from duration. End and retained audio mapping stay fixed.                                                                                                                                                                                               |
| Trim right by Δ        | Add Δ to duration (respect minimum edit unit). Plain media extends to available source handles; dialogue slots may extend into silence within sequence bounds.                                                                                                                                     |
| Split                  | Keep left ID, allocate right ID, add left duration to right `contentIn`. Both copy `takeIds` and active take and share the takes. Reject endpoint cuts.                                                                                                                                            |
| Take candidates        | Add to one or more clips, select, reorder, remove, or update label/source position. Scoped updates copy shared takes first. Selection invalidates clip waveform and audio plan; position updates invalidate every clip listing the take. Pruning deletes unreferenced takes. Resizing is separate. |
| Retime                 | Keep covered content, change rate (0.25–4): new rate sets timeline length, or new length sets rate, keeping anchored edge fixed. Plays as varispeed or, with a stretch engine, at source pitch.                                                                                                    |
| Expect                 | Assert clip or entity field values at that transaction step; reject the whole transaction on mismatch.                                                                                                                                                                                             |
| Set properties or mix  | Update metadata, name, gain, mute, or solo. When any track is soloed, only unmuted solo tracks sound.                                                                                                                                                                                              |
| Add, remove or reorder | Stable IDs. Removing a track and its clips is one transaction. Shared assets have independent lifetimes.                                                                                                                                                                                           |

**Worked edit.** Line `[12, 16)` s, `contentIn = 1`. Take B: source origin −1.5 s, available audio `[0, 2)` → audible `[12.5, 14.5)`. Split at 14 s → right clip has `contentIn = 3` s and 0.5 s audible B. Move right clip to 20 s → audible `[20, 20.5)`.

- Mixing tracks sum overlaps onto visual subrows; exclusive tracks reject overlaps with a reason. Adjacent half-open intervals are valid. Moves and trims leave neighbors in place.
- Snap candidates: markers, playhead, adjacent boundaries, frame/sample grid. CSS-pixel tolerance, tie-break by priority then stable ID, wider release distance against jitter, plus temporary bypass and exact numeric inputs.
- Drags capture base revision and preview the same command as keyboard/inspector edits. Release revalidates and commits one transaction; Escape or pointer cancel discards the preview.
- Atomic transactions bundle commands under one recording policy. Changing transactions return revision, changed IDs, patches, inverse patches, and affected time ranges. Generated IDs and plugin edits enter history so redo restores identical objects. Rejections return code, target, and reason. Seek and select change only session or transport.

## Playback and synchronization

| Mode                         | Clock and behavior                                                                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reference video with dubbing | Video element supplies clock. Observe displayed frames; schedule dubbed audio against mapped Web Audio output times.                                      |
| Audio-only mix               | Audio output clock anchors project time; schedule overlapping sources at absolute audio times.                                                            |
| External player              | Consume position, monotonic observation time, rate, state, and precision. Enable controls and mixing per adapter capabilities and measured sync accuracy. |

For video, pair `mediaTime` with `expectedDisplayTime` from frame callbacks, map to the audio clock via `AudioContext.getOutputTimestamp()`, and interpolate the playhead with `requestAnimationFrame`. Without those observations, sample `currentTime` and report estimated precision. Route guide audio or stems explicitly so each source plays once. Cross-origin media affects playback, analysis, and mixing capabilities. [Video frame callbacks](https://wicg.github.io/video-rvfc/) · [Web Audio output timestamps](https://www.w3.org/TR/2021/REC-webaudio-20210617/#dom-audiocontext-getoutputtimestamp) · [Media element audio and cross-origin resources](https://www.w3.org/TR/2021/REC-webaudio-20210617/#MediaElementAudioSourceNode-security)

Start with 100 ms lookahead scheduled every 25 ms, then tune from measurements. Adjacent spans share an absolute output sample with bounded phase correction at the far edge; timers fill the schedule, audio nodes govern onset. Include in-progress clips at their mapped source offset through clip gain, track gain, and master output. Rate changes update both time conversion and source consumption rate (ordinary resampling alters pitch). [Transport and audio scheduling](core-architecture.md#transport-and-audio-scheduling)

| Event                                         | Required behavior                                                                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Play or pause                                 | Separate intent from actual playback. Resume `AudioContext` on user interaction; surface rejected play requests.                                                                                                               |
| Scrub or seek                                 | Move requested playhead immediately. Keep one native seek in flight and the newest waiting target. Completion lacks a request ID: verify arrival and presented time where available, handle cancellation/timeout, then resume. |
| Stall, background interruption or rate change | Stop stale nodes, invalidate pending work, re-anchor on recovery. Apply small drift corrections to future scheduling, accounting for already-submitted output samples.                                                         |
| Loop or range end                             | Stop or seek to loop start at the half-open boundary. Reschedule spanning clips at source offsets.                                                                                                                             |
| Edit during playback                          | Rebuild affected interval, fade removed/replaced sources with a short gain ramp, keep unaffected audio running.                                                                                                                |
| Missing media                                 | Preserve clip identity and placement; wait for required references, report unavailable audition sources, relink assets by ID.                                                                                                  |

Player adapters expose `snapshot()`, `subscribe()`, `dispose()`, and supported controls (`play()`, `pause()`, `seek()`). Native actions update transport directly; user commands call the adapter once. Native seek completion defines the initial preview contract; frame-addressable decoding additionally requires demuxing, a PTS/keyframe index, and decoding to the target frame. [HTML media seeking](https://html.spec.whatwg.org/multipage/media.html#seeking) · [WebCodecs](https://www.w3.org/TR/webcodecs/)

## Timeline rendering and assets

A shared CPU layout drives rendering and hit testing. Like Lumen Charts, renderer selection adapts to dense geometry and can consume worker output; layout uses continuous project time and overlapping intervals. [Lumen Charts rendering guide](https://github.com/kjmin-dev/lumen-charts/blob/c261b75e2c719a3d43b04cb8aa2e9050d1974bf5/docs/guide/heatmap-scatter.md#choosing-a-renderer)

- Query visible tracks with `start < viewEnd && end > viewStart` (includes viewport-spanning clips). Virtualize vertically via cumulative row heights. All backends share clip rects, handles, marker hit regions, and stacking order.
- Map time via `x = (tick - viewStart) * pixelsPerTick`. Subtract viewport origin before converting to GPU floats. Keep time under pointer fixed during zoom. Manual scroll disengages playhead following until re-enabled.
- Batch clip bodies and waveform strips. Default WebGL2 with Canvas 2D fallback; opt-in WebGPU switches at a frame boundary once ready. On device loss or exhaustion, rebuild from the same scene on WebGL2 or Canvas 2D and report requested backend, effective backend, and fallback reason.
- Cache ruler and label layers; update playhead, time display, and active highlights separately. Steady playback in a fixed viewport needs zero static clip geometry uploads. Track headers, forms, menus, and searchable clip navigator stay in DOM.
- Per-channel min/max waveform pyramids keyed by asset ID, version, channel, bucket size, and tile. Split/trim/move change source window; take swaps change bound asset. Local workers and remote precomputed tiles share one provider interface. [BBC waveform data format](https://github.com/bbc/audiowaveform/blob/master/doc/DataFormat.md)
- One hour of stereo 48 kHz Float32 PCM ≈ 1.29 GiB. Stream reference video, cache nearby short takes, and use indexed independently decodable chunks for long stems. Budget PCM, tiles, and GPU buffers separately. Cancel stale work, check asset versions, release resources on dispose, and fall back to small main-thread batches without workers.
- Provide a labeled seek slider, keyboard clip navigation, numeric move/trim controls, and explicit split. Keep focused script rows mounted during virtualization. Suppress global editing shortcuts during text entry and IME composition. [W3C slider pattern](https://www.w3.org/WAI/ARIA/apg/patterns/slider/)

## Proposed public API

Vanilla setup supplying media element, assets, and project. Pass the same editor handle to any framework wrapper.

```js
import { commands, createEditor, time } from "@lumen-timeline/core";
import { createBrowserMedia, fromVideoElement } from "@lumen-timeline/media";
import { mountTimeline } from "@lumen-timeline/timeline";

const media = createBrowserMedia({
  reference: fromVideoElement(videoElement),
  assets: projectAssets,
});
const editor = createEditor({ project, media });
const view = mountTimeline(timelineElement, { editor, renderer: "webgpu" });

editor.session.select(["clip-12"]);
await editor.transport.seek(time.seconds(12));
editor.dispatch(commands.splitClip({ clipId: "clip-12", at: time.seconds(14) }));
editor.dispatch(commands.selectTake({ clipId: "clip-12", takeId: "take-b" }));
editor.history.undo();

view.dispose();
editor.dispose();
```

Subscribe to stable field snapshots with `editor.subscribe(selector, listener)`. Renderers use read-only `transport.onFrame(listener)`. Disposing the editor detaches listeners and nodes; the host retains ownership of the video element.

## Domain extensions and persistence

Plugins register versioned document fields, validation, migration, and split rules. Inspectors get read-only selections and a command dispatcher. Tools register scoped shortcuts, preview commands, decorations, and hit regions. Host adapters handle asset lookup, recording, translation, speech generation, and file delivery.

Requiring review on both halves of a split via plugin makes keyboard and pointer splits behave identically:

```js
const review = definePlugin({
  namespace: "studio.review",
  version: 2,
  validate: ({ value }) =>
    value?.status === "pending" || value?.status === "approved" ? undefined : "Unknown status",
  // Version 1 stored the status alone.
  migrate: ({ value }) => ({ status: value }),
  onSplit: () => ({ left: { status: "pending" }, right: { status: "pending" } }),
});
const editor = createEditor({ project, plugins: [review] });
```

See [Plugins and persistence](plugins-and-persistence.md) for authoring plugins and handling absent or newer payloads.

- Dubbing hosts keep one document per work and target language, sharing the reference video and original line IDs. Translations, candidate takes, and active choices belong to the target-language document; playhead restores from common video time.
- Script rows and timeline blocks select the same clip ID. Splits assign the right side a new line ID and split text by word timings when available; unaligned text stays left with an empty right draft flagged for review. Undo restores script and audio together.
- Generation requests capture clip ID, line ID, language, text revision, `contentIn`, clip revision, and settings. Add valid results once per job ID in a single transaction expecting the captured text revision and clip fields before `addTake`; stale results fail without modifying the project and remain with deleted-target results in host job history. Adding and applying candidates are separate actions.
- Adding a candidate to one split half updates only that clip's list; both halves still share earlier takes and assets. Editing a shared take for one half copies it first. Align recordings starting at sample 0 with `sourceAtContentZero = -contentIn` (project ticks); in the worked edit, the right take starts at its first sample with a −3 s origin. Undo restores the previous list.
- Save immutable snapshots with an expected revision; coalesce in-flight edits and surface conflicts. Migrate a copy, validate, and swap atomically. Preserve unknown extensions, disable operations needing absent extensions' semantics, and open newer unsupported core schemas read-only.
- Project JSON keeps all takes and editing data. Render plans freeze one revision's active streams, source intervals, placements, gains, mute, and solo decisions for browser mixing or export. Future interchange adapters should report unrepresentable fields or alternate takes.

## Release boundary

V1 covers synchronized reference-video and audio-only editing, accessible multitrack interaction, take-aware commands, constant clip speed (optional pitch-preserving stretch engine), plugin metadata, project persistence, GPU fallback, and four framework wrappers. Possible future extensions: multi-video compositing, transitions, speed ramps, frame-addressable decoding, finished-video encoding, collaborative editing.

Planned repo deliverables: redistributable synthetic fixtures, vanilla and framework consumers, reproducible browser benchmarks. Semantic-versioned packages with an independently versioned project schema and migration fixtures. [MIT license](../LICENSE). Exit criteria and quality targets: [roadmap](../ROADMAP.md).
