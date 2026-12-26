# Headless clip editing

`@lumen-timeline/core` provides synchronous move, trim, and split commands with transaction history. Run `npm ci` at the repo root to link workspaces and build the core with tsrs. The ES module runs in Node and browsers with TypeScript declarations. Examples call core alone and run unchanged under every framework wrapper—call `editor.dispatch` from event handlers as in [Getting started](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration). See [Watching state](#watching-state) for framework bindings.

```js
import { commands, contentAt, contentEnd, createEditor, unitsToTicks } from "@lumen-timeline/core";

const seconds = (value) => unitsToTicks(value, 1);
const editor = createEditor({
  project: {
    schemaVersion: 3,
    duration: seconds(30),
    tracks: [{ id: "voice", overlap: "exclusive", accepts: ["audio"] }],
    clips: [
      {
        id: "line",
        trackId: "voice",
        kind: "audio",
        start: seconds(12),
        duration: seconds(4),
        contentIn: seconds(1),
        takeIds: ["take-a"],
        activeTakeId: "take-a",
      },
    ],
    takes: [{ id: "take-a", assetId: "recording", streamId: "audio-0", sourceAtContentZero: 0 }],
  },
});

const cut = editor.dispatch(commands.splitClip({ clipId: "line", at: seconds(14) }));
if (cut.ok) {
  const [rightId] = cut.createdIds;
  editor.dispatch(commands.trimClip({ clipId: rightId, edge: "left", delta: seconds(1) }));
  editor.dispatch(commands.moveClips({ clipIds: [rightId], delta: seconds(2) }));
  editor.history.undo();
  editor.history.redo();
}
```

The right clip starts at 14 s (source 3 s). A 1 s left trim moves it to 15 s (content offset 4 s). A +2 s move places that source at 17 s. The left clip keeps its ID and active take; both list `take-a`.

## Project and command contract

- **Schema and IDs.** Provide a schema version, `tracks`, and `clips`. The editor writes schema 3 (`SCHEMA_VERSION`), migrates a copy of earlier schemas, and opens later schemas [read-only](plugins-and-persistence.md#schema-versions). Track and clip IDs are nonempty and unique per collection. Each clip requires a track ID, kind, start tick, positive duration, and integer content offset. Inputs are cloned and extra JSON fields preserved.
- **Timebase and tracks.** Positions use 282,240,000 ticks/second; an explicit `timebase` must match. `duration` sets a fixed exclusive end in ticks (default: seven-day limit). `minClipDuration` defaults to 1 tick. Tracks accept all kinds by default; constrain edits with `accepts`, `locked`, and `overlap: 'exclusive'`. Mixing tracks allow overlaps; exclusive clips may share an edge.
- **Source and extensions.** Optional `contentBounds: { start, end }` (content ticks) constrains retained content ends; clips without handles can extend into silence. Single-stream clips can use `source: { assetId, streamId, sourceAtContentZero? }` (extra JSON fields preserved) instead of takes; when `takeIds` is set, `activeTakeId` takes precedence. Take IDs, optional `color`, and JSON metadata survive edits. Move and trim preserve opaque extension data; splitting with extensions requires a registered [plugin](#plugins) `onSplit` per namespace or fails with `split-policy-required`.
- **Move, trim, split.**
  - Move: distinct clip IDs, signed delta, optional destination `trackId`. Validates all final positions together without changing content points.
  - Trim: left trim shifts start by delta, subtracts delta from duration, and shifts content offset by delta at clip [rate](#clip-speed). Right trim adds delta to duration. To move the cut between two clips that touch, trim both by one delta in one batch: `dispatch([trimClip({ clipId: left, edge: "right", delta }), trimClip({ clipId: right, edge: "left", delta })])`. Overlap is judged on the final placements, so the order does not matter. The timeline view does this in [roll mode](vanilla-timeline.md#edit-clips).
  - Split: cut at timeline tick `at` (strictly inside clip) or `atContent` (strictly between content edges). Pass unique `rightId` to own the ID, or read the [generated ID](#generated-ids-and-replay) from `createdIds`.
- **Create, delete, update.** `addClip({ clip, after? })`, `removeClip({ clipId })`, and `updateClip({ clipId, name?, color?, kind?, contentBounds?, source?, continuityId?, extensions?, gain? })` operate on unlocked tracks. In `updateClip`, `undefined` keeps a field and `null` clears an optional field. `addClip` applies move/trim placement, overlap, `accepts`, and bounds rules; omitting `id` generates one.

## Results and history

Pass a command array for an atomic batch, and `{ history: 'ignore' }` to bypass undo/redo stacks. See [selective history](selective-history.md) for defaults, conflicts, metadata, and retention.

- **Load validation.** Malformed projects throw `EditError`: `invalid-track` (name, mute, solo, gain), `invalid-clip` (name, take/continuity ID, extensions map), `invalid-rate` (out of range), `invalid-gain` (out of range), and `invalid-take` (malformed take or candidate list). Content time and take source positions stay within seven days of zero (safe-integer mapping). Other JSON fields remain untouched.
- **Snapshots.** `getSnapshot()` returns the immutable project and revision; retained snapshots stay valid after edits. Save as JSON and pass to `createEditor` to reopen at that revision. History is session-local.
- **Revisions and results.** Pass `{ expectedRevision }` to `dispatch`, `history.undo`, or `history.redo` to reject stale writes. Changes increment revision once and return `ok`, `revision`, `changedIds`, `createdIds`, forward/inverse clip patches, and `affected.before` / `affected.after` (including vacated track on cross-track moves). Zero-delta no-ops return `unchanged: true` at the current revision.
- **Patches and errors.** `clipPatches` / `inverseClipPatches` are `{ id, before, after, follows? }` (`undefined` = absent). Added and removed clips set `follows` to the preceding clip in the array (`null` = first, absent = end); splits place new clips after the cut clip. Each ID has one patch: removing a clip and reusing its ID in the same transaction updates it in place. `clipFieldChanges(patch)` lists changed fields in [content space](selective-history.md#replay-against-the-current-document). Rejections return `{ ok: false, revision, code, target, reason }` and keep both stacks intact. Undo reverses the full selection move; redo restores the exact split ID. A recorded edit after undo clears redo; an ignored edit preserves it.
- **Subscriptions.** `subscribe(selector, listener)` captures the initial value and returns an unsubscribe function. Listeners receive `(value, change, snapshot)` when the value changes by `Object.is` (select primitives or retained refs), delivered in revision order including reentrant edits. `dispose()` releases subscriptions and history.

## Markers

`project.markers` stores `{ id, start, duration?, label?, color?, extensions? }` with `start` and optional positive `duration` in project ticks. Point markers omit `duration` and may sit at an explicit sequence end. Region markers cover `[start, start + duration)` inside an explicit sequence duration. Snapshots sort markers by start then ID and omit the field when empty. An implicit sequence ends at the latest clip end, point marker, or region marker end. Query overlapping regions in O(log N + K) with `editor.read().regionsIn(range)`.

```js
editor.dispatch(
  commands.addMarker({ id: "chorus", start: seconds(30), duration: seconds(8), label: "Chorus" }),
);
editor.dispatch(commands.moveMarker({ markerId: "chorus", delta: seconds(2) }));
editor.dispatch(commands.updateMarker({ markerId: "chorus", label: "Chorus 1", duration: null }));
editor.dispatch(commands.removeMarker({ markerId: "chorus" }));
```

- **Combining.** Mixes with clip, track, take, and entity-data commands in one transaction.
- **Adding.** Omitting `id` [generates one](#generated-ids-and-replay).
- **Rejections.** `invalid-marker` (taken/empty ID, non-positive/non-integer duration, non-string label/color), `invalid-range` (outside sequence), `invalid-delta` (non-integer delta), `missing-marker`.
- **Commit results.** Reports `markerPatches` and `inverseMarkerPatches` as `{ id, before, after }` (`undefined` = absent). `changedIds` and `affected` cover clips only.
- **Undo and redo.** Preserves marker fields changed since the edit unless owned. Removing a marker requires matching the full recorded marker.

## Tracks

Create, update, reorder, and remove tracks in the same transaction model as clips.

```js
editor.dispatch(
  commands.addTrack({ track: { id: "sfx", name: "SFX", overlap: "mix", color: "#4d908e" } }),
);
editor.dispatch(commands.updateTrack({ trackId: "sfx", mute: true, gain: 0.75 }));
editor.dispatch(commands.reorderTracks({ trackIds: ["sfx", "voice"] }));
editor.dispatch(commands.removeTrack({ trackId: "sfx", removeClips: true }));
```

- **Commands.**
  - `addTrack({ track, after? })` inserts a track (generating an ID if omitted), optionally after `after`.
  - `updateTrack({ trackId, name?, overlap?, locked?, accepts?, mute?, solo?, gain?, color?, extensions? })` updates fields (`undefined` keeps, `null` clears optional fields). Switching `overlap` to `"exclusive"` or tightening `accepts` validates existing clips.
  - `removeTrack({ trackId, removeClips? })` removes an unlocked track. Pass `removeClips: true` to delete its clips atomically; otherwise it rejects with `track-not-empty`.
  - `reorderTracks({ trackIds })` takes a permutation of project track IDs.
- **Commit results.** Reports `trackPatches`, `inverseTrackPatches`, and `trackOrder` (when order changes). Mix changes (`mute`, `solo`, `gain`) reconcile active transport voices without dropping unrelated reservations.

## Clip gain

Optional linear `gain` scales clip audio on top of track `gain`, from `0` to `MAX_CLIP_GAIN` (16, ~+24 dB). Planned span `gain` is the product (0.5 × 0.5 = 0.25); `0` is silent. Snapshots omit `1`.

```js
// Six decibels down: 10 ** (-6 / 20).
editor.dispatch(commands.updateClip({ clipId: rightId, gain: 0.501 }));
// Back to the level as recorded.
editor.dispatch(commands.updateClip({ clipId: rightId, gain: null }));
```

- **Edits.** `addClip` and `updateClip` accept `gain`; `null` or `1` removes it. Split copies it to both halves; move, trim, and retime preserve it.
- **Validation.** `invalid-gain` rejects values below `0`, above `MAX_CLIP_GAIN`, or non-numbers on load and edit.
- **History.** Undo/redo restore it; `clipFieldChanges` reports `fields.gain`. Views draw waveforms at clip gain.

## Plugins

Pass `plugins` to `createEditor({ project, plugins })` to register extension schemas, migrations, and split policies per namespace via `definePlugin`:

```js
import { createEditor, definePlugin } from "@lumen-timeline/core";

const subtitles = definePlugin({
  namespace: "app.subtitles",
  version: 1,
  validate({ value }) {
    if (typeof value !== "object" || value === null || typeof value.text !== "string") {
      return "Subtitle extension must carry a text string";
    }
  },
  onSplit({ clip, left, right, value }) {
    return { left: value, right: { ...value, continued: true } };
  },
});

const editor = createEditor({ project, plugins: [subtitles] });
```

- **Validation.** `validate({ target, id, value })` runs on load and every edit touching `extensions` on a clip, track, marker, or take. Returning a nonempty string rejects with `invalid-extension`.
- **Splitting.** Every namespace on a split clip needs a registered `onSplit`; otherwise it rejects with `split-policy-required`.
- **Text fields.** Declaring `fields: { text: { type: "text" } }` enables `commands.editText({ target, id, namespace, field, base, edits })` (`{ from, to, insert }` in UTF-16 code units) on clips, tracks, and markers. Edits against an older `base` transform past concurrent changes and record as applied. Out-of-bounds, overlapping, surrogate-splitting, or `value`-field edits fail with `invalid-text-edit`. Helpers: `diffText`, `mergeText`, `mapTextPosition`. See [Text typed by several people](sync.md#text-typed-by-several-people).
- **Versions and missing plugins.** `version` is recorded in the project, `migrate` upgrades older payloads, and editors without a plugin keep payloads verbatim. See [Plugins and persistence](plugins-and-persistence.md).

## Takes

A take is a candidate for a clip slot: `{ id, assetId, streamId, sourceAtContentZero, label?, forkedFrom?, extensions? }`. `sourceAtContentZero` is in project ticks at content time zero, within seven days. `project.takes` is sorted by ID and omitted when empty. Clips list candidates in `takeIds` (display order) and play `activeTakeId`. Multiple clips can share a take; splits copy the list to both halves.

```js
const late = { assetId: "line-12-v3", streamId: "audio-0", sourceAtContentZero: -seconds(3) };
editor.dispatch([
  commands.expectData({ scope: "script", id: "line", key: "revision", value: 7 }),
  commands.addTake({ clipIds: [rightId], take: { id: "take-c", ...late }, activate: true }),
]);
editor.dispatch(commands.reorderTakes({ clipId: rightId, takeIds: ["take-c", "take-a"] }));
// Nudge take-a for the right half only. The left half keeps the original.
editor.dispatch(
  commands.updateTake({
    takeId: "take-a",
    clipIds: [rightId],
    newId: "take-a-right",
    sourceAtContentZero: seconds(1) / 50,
  }),
);
editor.dispatch(commands.removeTake({ clipId: rightId, takeId: "take-a-right" }));
editor.dispatch(commands.pruneTakes());
```

- **Canonical form.** Clips with candidates carry both `takeIds` and `activeTakeId` (`null` = none active); clips without carry neither. Load normalizes empty lists and missing `activeTakeId`.
- **Load rules.** Unique IDs; listed IDs must exist; active take must be listed. Unlisted takes stay valid until pruned.
- **Commands.** Combine with all other commands in one transaction. Editing a clip list on a locked track rejects with `locked-track`.
  - `addTake({ clipIds, take | takeId, activate? })`: registers a new take (omitting `id` generates one) or shares an existing one, appending to each clip (keeping position if already listed). Activates only if `activate: true`.
  - `selectTake({ clipId, takeId })`: listed take or `null`.
  - `removeTake({ clipId, takeId })`: rejects the active take with `active-take` (select another first, optionally in the same transaction). Keeps the take in the project.
  - `reorderTakes({ clipId, takeIds })`: permutation of the list.
  - `updateTake({ takeId, clipIds?, newId?, label?, sourceAtContentZero? })`: updates given fields only. Asset and stream are fixed—add a new take for new media.
  - `pruneTakes({ takeIds? })`: deletes unlisted takes (all or named); listed takes reject with `listed-take`. Call before saving and retire entity data for pruned IDs in the same transaction.
- **Updating some clips.** With `clipIds`, if other clips also list the take, it forks under `newId` (or a generated ID), replaces the original at the same position (and as active if active), and sets `forkedFrom`. If `clipIds` are the only users, it updates in place (`newId` unused). Check with `read.clipsListing(takeId)`.
- **Expectations.** `expectClip({ clipId, fields })` and `expectData({ scope, id, key, value })` compare deep JSON at their transaction position (`undefined` = absent). Mismatches and missing clips fail the transaction with `expectation-failed`.
- **Rejections.** `invalid-take` (taken ID, malformed, source past seven days, bad permutation, `newId` without `clipIds`), `missing-take` (unknown or unlisted), `active-take`, `listed-take`, `invalid-expectation`.
- **Commit results.** Reports `takePatches` and `inverseTakePatches` (`{ id, before, after }`). `changedIds` and `affected` include clips listing a take whose source position changed (replan); label changes do not replan.
- **Undo and redo.** Clip fields replay field-by-field by value (selection and reorder don't conflict). Candidate lists replay by element (concurrent adds both stay; each undo removes its own). See [Replay rules](selective-history.md#replay-against-the-current-document). Take fields follow marker rules. Presence follows listings (skips adding existing, skips removing missing or newly listed); listing a pruned take returns `history-conflict`.

## Clip speed

Optional `rate` sets content ticks played per timeline tick, from `MIN_CLIP_RATE` (0.25) to `MAX_CLIP_RATE` (4). A clip covers `duration × rate` of content from `contentIn` (at `1.25`, 4 s plays 5 s; at `0.8`, 3.2 s). Content time stays media time for `contentIn`, `contentBounds`, `sourceAtContentZero`, and `atContent`. Snapshots omit `1`.

```js
// Fit the right half into three seconds, keeping its end where it is.
editor.dispatch(commands.retimeClip({ clipId: rightId, duration: seconds(3), anchor: "end" }));
// Or set the speed itself; the length follows.
editor.dispatch(commands.retimeClip({ clipId: rightId, rate: 1.1 }));
const right = editor.getSnapshot().clips.find((clip) => clip.id === rightId);
contentAt(right, right.start + seconds(1)); // The content the clip plays one second in.
contentEnd(right); // Its last content position: contentIn + duration × rate.
```

- **Retime.** `retimeClip({ clipId, rate | duration, anchor? })` preserves content span and adjusts timeline length. `anchor` defaults to `"start"` (moves end); `"end"` moves start. No-ops return `unchanged`. Supported in preview.
- **Other edits.** Move preserves `rate`. Trim moves the content edge at the clip's rate. Split copies `rate`, starting the right half at the cut's content position; recording `atContent` replays accurately after concurrent retimes.
- **Rounding.** Non-1 rates round timeline-to-content to the nearest tick (half away from zero); `contentAt(clip, tick)` matches the editor and planner. Left-trimming can shift content end by 1 tick (1/5880 sample at 48 kHz). Where rounding alone would pass `contentBounds`, split and left trim shift the content start by that tick, and retime drops the last timeline tick. Rate 1 is exact.
- **Validation.** Load and `addClip` omit rate `1`. `invalid-rate` rejects out-of-range/non-number rates, both or neither of `rate`/`duration`, and durations that push `rate` out of range. `contentBounds` checks content end at clip rate (`source-bounds`).
- **History.** Non-1 placement replays atomically (start, duration, contentIn, rate): undoing a retime after an unrelated move returns `history-conflict`. `clipFieldChanges` reports `fields.rate`.

See [media transports](media-transports.md#clip-speed) for varispeed and time-stretched playback.

## Clips that follow a stream

A clip with `open: true` follows an actively recording stream, such as a [live broadcast](live-timeline.md). Stored `duration` holds its last written length; runtime stream length comes from the [stream catalog](playback-read-api.md), so growth changes no revision.

```js
editor.dispatch(
  commands.addClip({
    clip: {
      id: "air",
      trackId: "broadcast",
      kind: "broadcast",
      start: 0,
      duration: 1,
      source: { assetId: "broadcast", streamId: "audio" },
      open: true,
    },
  }),
);
// Closed at the playhead: the left half keeps the broadcast so far, the right half follows on.
editor.dispatch(commands.splitClip({ clipId: "air", at: playhead }));
reachedDuration(clip, streamEnd, sourceAtContentZero); // Its length once the stream reaches streamEnd.
```

- **End.** `reachedDuration(clip, streamEnd, sourceAtContentZero)` computes timeline length from `contentIn` to `streamEnd` (source ticks), never below stored `duration`. `planAudio` plans to catalog `availableEnd`; the [timeline view](vanilla-timeline.md#a-live-transport) draws to its `streams` end. Queries like `clipsIn` treat open clips as extending past every tick.
- **Rules.** Requires a stream (`source` or takes) at rate `1`. On exclusive tracks nothing may start after it (`overlap`). Move and left trim keep it open; right trim and retime fail with `open-clip`.
- **Closing.** Splitting past start closes the left half there and keeps the right half open (retaining remaining stored length). `updateClip({ clipId, open: null })` closes at stored `duration`; `open: true` opens a closed clip with a stream. Splits record `atContent` for exact replay.
- **Schema.** Schema 3 feature. Schema-2 editors open read-only and treat the clip as ending at stored `duration`.

`packages/core/test/open-clips.test.ts` covers validation, exclusive tracks, refused edits, splits past stored end and replay, queries/planning as the stream grows with no revision change, and save/reopen.

## Generated IDs and replay

Splits, new markers, new takes, and take copies generate `<actor>-<n>` when no ID is passed, sharing one counter per `actor`.

```js
const editor = createEditor({ project, actor: "ana.4f2c" });
const cut = editor.dispatch(commands.splitClip({ clipId: "line", at: seconds(14) }));
// cut.createdIds is ["ana.4f2c-1"], and cut.commands carries the same ID:
// [{ type: "split", clipId: "line", atContent: ..., rightId: "ana.4f2c-1" }]
otherEditor.dispatch(cut.commands);
```

- **Actor.** Assign a unique `actor` per session (e.g., user ID + session token) to avoid collisions. Default: 12 random characters.
- **Counter.** Starts past the highest `n` for that actor across clips, markers, and takes, skipping taken IDs.
- **Commit commands.** `commands` contains the transaction with generated IDs filled in and splits recorded by `atContent` (surviving concurrent moves). Replaying at the same revision produces the same snapshot. Nested values are shared with input—treat both as immutable.
- **Undo and redo replay.** Undo/redo commits emit one `replay` command: `{ type: "replay", clipPatches, dataPatches, markerPatches, takePatches }`. A replay must form its own transaction and follows undo [replay rules](selective-history.md#replay-against-the-current-document) (per-field ownership; `history-conflict` on changed fields or broken invariants like exclusive overlap). Malformed records from another source are parsed like a loaded project and fail with `invalid-replay`. With `record`, it creates one undoable edit. JSON omits `undefined` fields.

## Replace the document

`editor.replace(snapshot)` adopts another snapshot of the same project in place—for sync ordering or loading saved revisions without rebuilding views.

```js
const result = editor.replace(savedSnapshot);
// result.history is "replace", and its patches describe the difference.
```

- **Same project.** Requires matching `id` (if set), sequence bounds, and timebase; track adds, removes, updates, and reorders diff cleanly. Mismatches fail with `foreign-snapshot`; invalid inputs use load error codes. Earlier schemas/plugin versions migrate first. Unreadable schemas/plugin versions fail with `unsupported-schema`; read-only editors fail with `read-only`. Nothing changes on failure.
- **One notification.** Preserves subscriptions and emits one `history: "replace"` commit with track, clip, marker, take, and data patches plus one `replay` command. Identical documents return `unchanged`.
- **Selection and history.** Selection drops missing clip IDs. History stays and conflicts where fields changed.
- **Revisions and IDs.** Revision advances to `snapshot.revision` if newer, else current + 1. ID counter moves past all snapshot IDs for `actor` and never moves back.
- **Own snapshots.** Passing an object from `getSnapshot()` (same realm) skips validation and shares immutable records (cost proportional to diff). JSON copies validate normally and yield the same document. `createEditor` behaves the same way.

To replay edits after a replacement (e.g., unconfirmed sync edits), pass `{ rebases: commit }`. No new history entry is recorded; instead, the entry `commit` recorded or moved adopts the new records (no-op if that entry is gone).

## Dispatch gate

`editor.setGate(gate)` decides validated dispatch, undo, and redo calls before commit. `setGate(null)` removes it.

```js
editor.setGate(({ history, commands, targets, revision }) =>
  online ? "commit" : { readOnly: "offline" },
);
```

- **Inputs.** Runs after validation, before state changes. Receives `history` (`record`, `ignore`, `undo`, `redo`), `commands` (generated IDs filled in, or one `replay`), proposed `revision`, and `targets` (changed clip/marker/take IDs and entity data records). Skips unchanged/invalid transactions and `replace`.
- **Commit.** `"commit"` proceeds.
- **Read-only.** `{ readOnly: reason }` rejects with `read-only` and `target: reason`.
- **Hold.** `"hold"` returns `{ ok: false, held: true, code: "held", commands, targets }` with no revision, history, or notification changes. Held splits already carry their generated IDs for later dispatch.
- **Read-only projects.** Later-schema projects reject every transaction with `read-only` and `target: "newer-schema"` before the gate runs. `editor.readOnly` exposes that reason or `null`.
- **Rules.** Synchronous, valid decision only, no reentrant dispatch/undo/redo/replace. Thrown errors propagate with no state change.

## Watching state

Vanilla hosts read stable derived values with `watchEditor` and `watchSelect`; the [framework wrappers](frameworks.md) build on them. Each tab renders the selected clip and active take using `editor` from [`host.js`](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration).

<!-- framework-tabs -->

**Vanilla**

```js title="inspector.js"
import { shallowEqual, watchEditor, watchSelect } from "@lumen-timeline/core";
import { editor } from "./host.js";

const inspector = watchSelect(
  watchEditor(editor),
  ({ snapshot, selection }) => {
    const clip = snapshot.clips.find((c) => c.id === selection.at(-1));
    return { clipId: clip?.id ?? null, takeId: clip?.activeTakeId ?? null };
  },
  shallowEqual,
);

// The page holds <output id="inspector"></output>.
const output = document.querySelector("#inspector");
const render = ({ clipId, takeId }) => {
  output.textContent = clipId ? `${clipId}: ${takeId}` : "No clip selected";
};
render(inspector.get());
export const stop = inspector.subscribe(() => render(inspector.get()));
```

**React**

```jsx title="Inspector.jsx"
import { shallowEqual } from "@lumen-timeline/core";
import { useEditorSelector } from "@lumen-timeline/react";
import { editor } from "./host.js";

const selected = ({ snapshot, selection }) => {
  const clip = snapshot.clips.find((c) => c.id === selection.at(-1));
  return { clipId: clip?.id ?? null, takeId: clip?.activeTakeId ?? null };
};

export function Inspector() {
  const { clipId, takeId } = useEditorSelector(editor, selected, shallowEqual);
  return <output>{clipId ? `${clipId}: ${takeId}` : "No clip selected"}</output>;
}
```

**Svelte**

```svelte title="Inspector.svelte"
<script>
  import { shallowEqual } from "@lumen-timeline/core";
  import { editorSelector } from "@lumen-timeline/svelte";
  import { editor } from "./host.js";

  const inspector = editorSelector(
    editor,
    ({ snapshot, selection }) => {
      const clip = snapshot.clips.find((c) => c.id === selection.at(-1));
      return { clipId: clip?.id ?? null, takeId: clip?.activeTakeId ?? null };
    },
    shallowEqual,
  );
</script>

<output>
  {inspector.current.clipId
    ? `${inspector.current.clipId}: ${inspector.current.takeId}`
    : "No clip selected"}
</output>
```

**SolidJS**

```jsx title="Inspector.jsx"
import { shallowEqual } from "@lumen-timeline/core";
import { createEditorSelector } from "@lumen-timeline/solid";
import { editor } from "./host.js";

export function Inspector() {
  const inspector = createEditorSelector(
    editor,
    ({ snapshot, selection }) => {
      const clip = snapshot.clips.find((c) => c.id === selection.at(-1));
      return { clipId: clip?.id ?? null, takeId: clip?.activeTakeId ?? null };
    },
    shallowEqual,
  );
  return (
    <output>
      {inspector().clipId ? `${inspector().clipId}: ${inspector().takeId}` : "No clip selected"}
    </output>
  );
}
```

**Vue**

```vue title="Inspector.vue"
<script setup>
import { shallowEqual } from "@lumen-timeline/core";
import { useEditorSelector } from "@lumen-timeline/vue";
import { editor } from "./host.js";

const inspector = useEditorSelector(
  editor,
  ({ snapshot, selection }) => {
    const clip = snapshot.clips.find((c) => c.id === selection.at(-1));
    return { clipId: clip?.id ?? null, takeId: clip?.activeTakeId ?? null };
  },
  shallowEqual,
);
</script>

<template>
  <output>
    {{ inspector.clipId ? `${inspector.clipId}: ${inspector.takeId}` : "No clip selected" }}
  </output>
</template>
```

<!-- /framework-tabs -->

Framework wrappers subscribe on mount and clean up on unmount; in vanilla JS, call `stop()`.

- **`watchEditor(editor)`** exposes `{ snapshot, selection, history }`, changing identity only when one of the three changes. Combined commit/selection/history updates notify once. Subscribes only while listeners exist; `get()` still returns current state with none. Unsubscribe before disposing the editor.
- **`watchSnapshots(source)`** wraps any source with `snapshot()` and `subscribe(listener)` (e.g., transports), keeping identity stable when `snapshot()` returns the same object between notifications.
- **`watchSelect(source, select, isEqual)`** runs `select` on source changes and notifies only when `isEqual` (default: `Object.is`) differs, preserving identity otherwise. `shallowEqual` compares arrays and plain objects one level deep.
- **Delivery.** `subscribe(listener)` returns an unsubscribe function; subscribing the same function twice registers two listeners. Reentrant edits notify again with final state. A listener error is reported without blocking other listeners.

## Canonical order

Snapshots sort markers by start then ID, takes by ID, and each track's clips by start then ID. IDs compare by UTF-16 code unit (JavaScript `<`), not UTF-8 byte order (which differs outside the Basic Multilingual Plane).

## Regression checks

- `npm test`: validation, immutable snapshots, source handles, atomic selection moves, stale revisions, 1,000-edit undo/redo trace, and `precision.test.ts` (1,000 seeded trims/splits/moves per seed verifying single-clip deltas, matching cut samples, and exact redo IDs).
- `npx playwright install chromium` then `npm run verify:pcm`: offline browser fixture checks every rendered sample at 44.1 and 48 kHz across all four edits, undo, and redo (independent source indices, silence, overlapping track). The real-time Chrome probe also splits and undoes through the editor. [Playback probe instructions](clock-and-wasm.md#reproduce)
- **Preview.** `editor.preview(moveOrTrim, { expectedRevision })` accepts one Move/Trim command or an ordered array. It validates privately against final track layout, returning the current revision and immutable `placements` or a dispatch error. Zero subscriptions, IDs, revisions, or history entries. Revalidate at commit time.
