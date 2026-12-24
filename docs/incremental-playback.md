# Apply edits to a running player

The browser clock probe consumes revision-pinned audio plans. Each voice is one clip's pending or scheduled audio source; moving dialogue across the playhead updates that voice while a running music source keeps its node, source offset, and reserved end sample.

## Attach a source

Experimental `VideoTransport` takes a video element, `AudioContext`, output node, and:

```js
const driver = new VideoTransport(video, audio, master, {
  editor,
  catalog,
  resolveBuffer: (span, signal) =>
    assets.loadStream(span.assetId, span.assetVersion, span.streamId, signal),
  onError: (error, span) => host.reportAudioError(span.clipId, error),
});
// When the host replaces the immutable catalog:
driver.setCatalog(nextCatalog);
```

Return a decoded `AudioBuffer` (or promise) starting at native sample `0` and covering the planned source end at the declared rate. `catalog` maps each take's asset and stream to a version and available samples; a new catalog version can update one asset while leaving others intact. Buffers belong to the resolver.

## Scheduling behavior

- Scheduler wakeups scan a 100 ms lookahead, reserving discovered voices through their full audible end. A playhead already inside a clip starts at its mapped native sample offset.
- Editor notifications pin the delivered snapshot. Changed IDs and old/new track intervals flag edits intersecting the lookahead or active reservations. Matching bindings (take, asset version, stream, source mapping, audible interval, continuity chain, gain) keep their nodes. Metadata-only edits advance the read handle without touching the audio graph; replace `catalog` explicitly if metadata changes it.
- Async results bind only while owning the reservation in the current generation, replanning at the current clock first. Cancelling aborts `signal`; late completions cannot attach audio. Failed loads report errors and can retry on catalog refresh. Missing stream bindings appear in planner issues.
- Adjoining boundaries key on track and optional clip `continuityId`: unambiguous neighbors share an output sample, while overlapping chains on a mixing track stay distinct. When a producer changes or finishes decoding after its successor is booked, reconcile the future reservation with the ready buffer; playing sources keep their reservation unless their own mapping changes.
- Seek, seek-based loop, native stall, pause, and disposal invalidate the generation; ordinary edits keep the video clock anchor. Clock-slip detection compares presented frames to playing voices' output-sample spans: same-direction error >25 ms for ≥200 ms reacquires the clock; isolated jitter does not. Soak reports include reacquisition count and 10 s offset summaries. Disposal detaches the editor subscription; caller owns editor and `AudioContext`.

## Verification

`npm test` runs fake-clock tests for node identity, start/stop calls, shared seams, delayed loads, stale results, and recovery. `npm run verify:pcm` runs native renders (`npm run verify:sync -- firefox --pcm` or `npm run verify:sync -- webkit --pcm` for other engines).

The continuous fixture uses one `OfflineAudioContext` at 44.1 and 48 kHz with explicit observation times for a dialogue move, undo, redo, and ignored take-status update inside a music clip, verifying the music reservation and sample-exact mixed PCM. With edit-state renders, that covers **34 renders and 3,840 samples per engine** (1,792 from continuous graphs).

Real video-clock probes: `npm run verify:sync -- chrome`, `npm run verify:sync -- chrome --control` (100 ms downstream delay), and `npm run verify:sync -- chrome 90` (90 s continuous). Earlier 30-minute measurements and browser-output limits live in the [clock report](clock-and-wasm.md); read contract is in the [core API guide](playback-read-api.md).
