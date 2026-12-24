# Query clips and plan audio

`editor.read()` pins the current immutable document and track layouts. Pass a snapshot from a selector to `editor.read(snapshot)` to query that exact revision even after later edits. Retained handles stay readable across move, undo, and redo. Examples call `@lumen-timeline/core` directly, as in [Getting started](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration).

```js
const read = editor.read();
const range = { start: unitsToTicks(142, 10), end: unitsToTicks(143, 10) };
const visible = read.clipsIn(range, { trackIds: ["dialogue", "music"] });
const catalog = {
  version: 1,
  streams: {
    recording: {
      "audio-0": { assetVersion: 3, sampleRate: 48000, availableStart: 0, availableEnd: 960000 },
    },
  },
};
const plan = read.planAudio(range, catalog);
const preview = read.planAudio(range, catalog, { takeOverrides: { line: "take-b" } });
const alone = read.planAudio(range, catalog, {
  takeOverrides: { line: "take-b" },
  isolate: "line",
});
```

- **Ranges and ordering.** Ranges use half-open safe-integer project ticks (empty = no clips). Results follow document track order, then start, then clip ID. Explicit `trackIds` accepts existing IDs and ignores duplicates. Returned clip references are immutable and include muted placements and empty take slots.
- **Markers.** `read.markersIn(range)` returns markers with `range.start <= start < range.end` in snapshot order. `read.nextMarker(tick)` returns the first marker after a safe-integer tick; `read.previousMarker(tick)` returns the last before it (`undefined` if none).
- **Catalog.** Supply one synchronous immutable catalog per version. Catalog and asset versions are nonempty strings or nonnegative safe integers.
  - **Streams.** Clips resolve active [takes](headless-editing.md#takes) via `streams[take.assetId][take.streamId]`. Take source positions use project ticks; stream availability uses native sample indices.
  - **Overrides.** `takeOverrides` maps clip IDs to another candidate take or `null` (silence) without editing the project. Unlisted takes report `unresolved-take`.
  - **Isolation.** `isolate` plans one clip as if its track were soloed and unmuted. Track gain still applies, and only that track can report `invalid-gain`. Unknown clips plan nothing. Used by [isolated audition](media-transports.md#audition).
  - **Candidates.** `read.takesOf(clipId)` returns frozen takes in list order (same array identity across revisions with identical clip and takes). `read.clipsListing(takeId)` returns listing clip IDs. Unknown IDs throw `missing-clip` or `missing-take`.
- **Spans.** Each audible span reports clip, track, take, asset/version, stream, sample rate, linear track gain, optional `chainId`, [rate](headless-editing.md#clip-speed) (`1` at normal speed), and `sourceOriginTick` (source at project tick 0). Non-1 rates advance `rate` source ticks per timeline tick via `contentAt`. `audible` covers the full available placement; `window` covers the requested intersection. Both include project ticks (`start`/`end`) and half-open native sample indices (`sourceStart`/`sourceEnd`), so schedulers can discover from a short window and reserve through `audible.end`.
- **Silence and issues.** Absent active takes, zero-sample intervals, muted tracks, and zero gain produce silence; default track gain is `1`. When any track is soloed, only unmuted solo tracks contribute. `issues` reports clip and take IDs for `unresolved-stream` (with asset/stream IDs) and `invalid-stream` (malformed binding). Queries never change revision, subscriptions, or history.

Run `npm test` for seeded brute-force comparisons, pinned reads, and sample-boundary fixtures. Run `node experiments/query/run.mjs` for the 40-track, 20,000-clip sparse and dense benchmark (visited tree roots, matches, warm public query p95 for one named track).
