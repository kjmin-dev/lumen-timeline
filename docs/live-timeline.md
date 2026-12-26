# A timeline on a live broadcast

Pairs a [Media over QUIC](https://moq.dev) live broadcast in `@moq/watch` with a frame-synced timeline, live recording, scrubbing, and keyframe clip cutting. The ruler and following clips grow with the broadcast without project revisions.

[Plan](plans/live-timeline.md) · [Running the live demo](live-demo.md) · [Attach to an existing player](external-players.md) · [Long media](long-media.md)

| Piece                                        | Role                                                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lumen-timeline/live` (`packages/live`)     | Dual-source live transport; recording index, files, and HTTP follower; MSE recording player; audio reader and peaks.                                                    |
| `@lumen-timeline/live/moq`                   | `createMoqEdge` (`@moq/watch` playback and presented frame) and `followIndexTrack` (index over the same relay connection). Peers: `@moq/watch` 0.6.6, `@moq/net` 0.4.8. |
| `apps/recorder`                              | Rust (`moq-net` 0.3.24, `moq-tokio` 0.19.38). Writes CMAF group fragments, index, and waveform peaks to a directory or S3-compatible bucket.                            |
| `apps/live-api` (`@lumen-timeline/live-api`) | Node/Worker fetch handler: manifest, index, byte-range media/peaks, signed access, and keyframe clip cutting.                                                           |
| `apps/live-demo`                             | Site live-demo broadcaster; publishes and records the fixture only while watched.                                                                                       |
| `examples/live`                              | Local relay, fixture, recorder, demo pages, and verification traces.                                                                                                    |

## Run it

```sh
npm run build                 # the packages
npm run build:recorder        # cargo build --release of apps/recorder
npm run moq:tools             # moq-relay 0.17.18 and moq 0.14.18, checked against pinned SHA-256s
npm run build:live            # the example pages, with Vite
npm run live                  # a relay, the fixture, the recorder and the server; prints the page's URL
```

Requires ffmpeg and Rust 1.95+. `npm run live` starts a relay on `localhost:4470` (self-signed cert trusted via fingerprint) and publishes the ffmpeg-encoded 30 fps fixture via `moq import fmp4`: numbered frames, binary frame markers in the lower half (for pixel-based trace checks), and a white flash + 1 kHz beep each second. The recorder writes to a temp directory served by the live API.

## The edge

```js
import { createLiveTransport } from "@lumen-timeline/live";
import { createMoqEdge } from "@lumen-timeline/live/moq";

const edge = createMoqEdge({
  url: new URL("https://relay.example.com/anon"),
  broadcast: "studio/show.hang",
  canvas,
});
const transport = createLiveTransport({ edge: edge.source, origin });
mountTimeline(element, { editor, transport });
```

- **The clock.** `@moq/watch`'s `Player` reports `renderer.out.timestamp` on the animation frame it draws. `origin` is tick zero in µs (from the first recorded video group).
- **Paused.** Pausing holds the screen frame. With a recording attached, playback resumes from that frame instead of jumping live.
- **Sound.** `setMuted` and `setPaused` drive the player's signals. The transport mutes the outgoing source before unmuting the incoming one.
- **Stalls.** `@moq/watch` cannot recover from a silent or failed decoder, so the edge restarts after 3 s without a frame while playing, visible, and connected to a live broadcast. Repeated failures back off 2× up to 30 s. `edge.restarts()` returns the count. Use `watchStall` for other players.
- **WebSocket.** Falls back to WebSocket where QUIC is blocked. `WebSocketStream` is removed while an edge is open to avoid a Chromium 156–159 crash when a peer disconnects mid-write; `edge.close()` restores it.
- **Protocol in Chromium.** Chromium (151–162 tested) can crash the page when a relay goes away under a `moq-lite` session over WebTransport. Relay restarts under test crashed 6–27% of pages over `moq-lite` and about 1 in 2,000 over `moq-transport`, so the edge asks for `moq-transport` first there, on a connection of its own. A relay that speaks only `moq-lite` still works, at the higher rate. Only a fixed Chromium, or WebSocket, rules the crash out. `moq-transport` starts with a larger buffer ([Latency](#latency)).

## The recording

Subscribes to every CMAF track in the catalog and writes under `--out` (directory or `s3://<bucket>/<prefix>`):

| File                        | Contents                                                                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`             | Track kind, codec, timescale, init segment, `origin` (first video group timestamp / tick zero), `peaks` (summarized audio track and layout), and `index` page size and first kept page.                                                                           |
| `media/<track>/<group>.m4s` | Single-group CMAF fragment. Combined with the init segment, forms a playable fMP4.                                                                                                                                                                                |
| `peaks/<track>/<page>.f32`  | Min/max pairs per 1,024 decoded audio samples from tick zero, 8,192 pairs per page (`buildPeakOverview` layout). Empty pairs hold +∞ / −∞.                                                                                                                        |
| `index/<page>.jsonl`        | One JSON line per entry, numbered by `seq`: fragment (group, decode time, timestamp, duration, keyframe flag), gap, or prune. 256 entries per page (`floor(seq / 256)`). Full pages never change; the active page is rewritten on update (buckets cannot append). |

```sh
lumen-recorder --connect https://relay.example.com/anon --broadcast studio/show.hang --out recordings/show \
  [--index studio/show.index] [--retain 7200]
```

- **A bucket.** `s3://` reads `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_ENDPOINT_URL` (R2 or S3). Entries write and publish only after their fragment stores. Failed writes retry from memory, so long outages consume RAM.
- **Restarting.** Re-running on the same `--out` resumes the index and rewrites partial peak pages from the resume point.
- **The index track.** Publishes each entry as a group on `index.jsonl` of `--index` (default: broadcast name with `.index` for `.hang`). `followIndexTrack` reads it; sequence holes fall back to the HTTP index.
- **Gaps.** Holes become `gap` entries once older than the 30-second subscription window. Late groups held during a relay outage fill holes before reporting.
- **Reconnection.** After a drop, reconnects from the group after the newest recorded (still held by the relay if buffered). Stalled connections are replaced.
- **Retention.** `--retain <seconds>` deletes expired fragments, peak pages, and fully expired index pages, recording a `prune` entry.

The live API serves `/api/recordings/<name>/`: `manifest.json`; `index?after=<seq>&wait=<ms>` (long-polling in Node); byte-range `media/…`, `peaks/…`, and `clips/…`; and `POST clips`. `createLiveApi({ store })` accepts any store with `get(key, range)` and `put(key, bytes)` (`directoryStore` in Node, `bucketStore` for R2). `GET /api/time` returns `{ now }`; `maxClip` caps clip length.

Workers answer index requests immediately, so `followRecording` waits `poll` ms (default 2,000) after empty responses. New entries still arrive over the index track.

### Signed access

With `access: { key }`, unsigned object requests return 403. `GET /api/recordings/<name>/access` returns `{ query, expires, relay }` (default TTL: 10 min; `relay` from `access.relay`). Gate issuance with `access.authorize(request, recording)` (allows everyone by default).

```js
const recording = await followRecording({
  base,
  access: async () => {
    const access = await requestAccess(base);
    if (access.relay) edge.setUrl(access.relay); // Used from the next connection on.
    return access;
  },
});
```

`followRecording` refreshes at two-thirds TTL and on 403 responses. `recording.url(key)` appends the latest signature. Signatures scope to one recording and its expiry, not individual objects.

```js
import {
  createRecordingIndex,
  followRecording,
  recordingCatalog,
  recordingStreams,
} from "@lumen-timeline/live";

const recording = await followRecording({ base: new URL("/api/recordings/show/", location.href) });
recording.index.range(); // The recorded ticks.
recording.index.keyframeAtOrBefore(tick); // Where a cut at `tick` falls.
recordingCatalog(recording.index, "broadcast"); // A stream catalog whose audio grows.
recordingStreams(recording.index, "broadcast"); // The timeline's `streams` option.
```

## One transport, two sources

```js
const player = createRecordingPlayer({ video, index: recording.index, url: recording.url });
await player.ready;
const past = createVideoTransport({ video, frameRate: 30, context, editor, catalog, media });
const transport = createLiveTransport({
  edge: edge.source,
  origin: recording.index.origin,
  past: pastSource(past, player),
  recorded: recording.index,
});
```

- **Seeks.** Seeks inside the recording play via the media element and present the target tick's frame. Seeks at or within `edgeMargin` (default 1 s) of the edge jump live, like `goLive()`. Out-of-range seeks reject with `RangeError`.
- **Catching up.** Playback reaching the edge returns to live.
- **One source audible.** The outgoing source is muted and paused before the incoming one unmutes. Interrupted `play()` calls resolve instead of rejecting.
- **Buffering first.** Appends fragments ahead of the playhead (nearest first) and keeps recent seconds behind it. Missing history behind the playhead is not backfilled (WebKit can paint those frames right after a seek); seeking back fetches it. `prepare(tick)` buffers target fragments before moving the element, since infinite-duration MSE clamps seeks to buffered ranges. Superseded seeks never move the element. Buffers freeze until the target frame presents (or 500 ms post-seek), dropping superseded in-flight fragments.
- **The element's time.** Element `0` equals tick zero: `timestampOffset` is `-origin` plus 1 µs so rounding cannot push the first frame negative and drop its group.
- **Holes.** Playback hitting a recording hole buffers what follows and skips to it, or waits for recording to resume. Seeking into a hole lands where every track is recorded again, so the presented tick can lie past the requested one.
- **Pausing and failing.** Pausing or playing while a seek buffers decides whether playback continues when it lands. A failed seek rejects and returns to the source shown before it.

Snapshots include `source` (`"edge"` or `"past"`), `live: { edgeTick, atEdge }`, and `recorded`. The [timeline view](vanilla-timeline.md#a-live-transport) uses `live` to extend its ruler and follow the edge until the user pans.

## Waveforms

`createRecordingAudio({ index, url })` exposes recorded audio via:

- **Peaks.** `overview()` fetches completed recorder peak pages from tick zero. Columns of ≥1,024 samples draw directly without decoding, so late joiners skip decoding history. With `--retain`, peaks start at the first page kept.
- **Samples.** `reader` decodes (WebCodecs) only the fragments covering a cache chunk plus one preceding warm-up fragment, serving closer zoom levels and project audio. Cache chunks read at the old recording edge re-fetch once the recording grows.

`diagnostics()` returns decoded packet and fetched peak-page counts.

## Range marks and clips

Region markers preview the cut in-point via `index.keyframeAtOrBefore`. `POST /api/recordings/<name>/clips` with `{ start, end }` (µs from tick zero) creates `clips/<id>.mp4`:

- Copies video fragments without decoding from the keyframe at or before `start` up to the first fragment starting at or after `end`. Ranges across gaps (one frame or more) return 409; out-of-range requests return 416.
- Copies audio from its first sample at or after the video start (within one AAC frame).
- Merges init segments into one fMP4 (video track 1, audio track 2), zeroes decode times, renumbers sequences, and interleaves fragments in time order.

The response returns the clip object path, `start`, `end`, fragment list, and audio offset. The example adds the cut clip to its clip track.

## Latency

`createLatencyMeter({ subscribe, publishedAt })` reports median and p95 publish-to-draw latency over the latest 1,800 frames. `edge.publishedAt()` reads the publisher's catalog clock for the frame on screen. `estimateClockOffset(new URL("/api/time", api))` measures viewer-to-server clock offset within half the fastest RTT (leaving only server-to-publisher drift).

`npm run verify:live-latency` runs against a local relay (shared clock) and confirms the catalog clock is within two frames of the first frame's hand-over to the publisher.

| Relay                      | Engine   | Wire         | Protocol         | Frames | Median | p95    |
| -------------------------- | -------- | ------------ | ---------------- | ------ | ------ | ------ |
| `moq-relay` 0.17.18, local | Chromium | WebTransport | moq-lite         | 1,201  | 48 ms  | 60 ms  |
| `moq-relay` 0.17.18, local | Chromium | WebTransport | moq-transport-18 | 1,201  | 127 ms | 142 ms |

From publisher hand-over to draw animation frame on a 4-core Linux container with headless Chromium (excludes encoding and display). Cloudflare's relay and Safari are unmeasured.

The 80 ms delta is `@moq/watch`'s jitter buffer: `moq-lite` reports RTT so it holds `max(20 ms, 1.25 × RTT)`; `moq-transport` reports none so it holds 100 ms. Override with `createMoqEdge({ delay })` (ms). Since the edge asks for `moq-transport` first in Chromium, the `moq-lite` row is what `@moq/watch` does by itself; draft 22, which `moq-relay` picks now, measures the same as draft 18.

## Over draft 18 of the IETF's transport

Cloudflare's relay speaks `moq-transport`, not `moq-lite`. Set `MOQ_LISTEN_VERSION=moq-transport-18` to test locally; edge, recording seeks, clips, and the index track all pass traces over it. Limitation: `moq-net` cannot request already-published groups prior to draft 20, so media during recorder reconnects becomes a permanent gap (a 3 s relay drop lost 5.9 s).

## Verify it

Each trace spawns its own relay, fixture, recorder, and server and accepts `chromium`, `firefox`, or `webkit`. CI runs all traces on all engines on `main`; PRs run all in Chromium plus `live-edge`, `live-recovery`, `live-faults`, and `live-holes` in Firefox and WebKit.

| Command                        | Checks                                                                                                                                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run verify:live-edge`     | Playhead matches canvas frame number within 1 frame on every animation frame (`--minutes 10` for the gate).                                                                                                                                               |
| `npm run verify:live-growth`   | Synthetic 2-hour recording grows under a following view ([timeline guide](vanilla-timeline.md#a-live-transport)).                                                                                                                                         |
| `npm run verify:live-past`     | 100 seeded seeks + 40 seeks to evicted media show only prior or target frame; 40 bursts of 5 seeks settle on the last; 100 seeded source/seek switches with stalled requests never double-play audio and keep the presented source audible while playing. |
| `npm run verify:live-recovery` | Relay drops and restarts while following and after panning: keeps selection/position, resumes live, and matches recording holes 1:1 with index gaps.                                                                                                      |
| `npm run verify:live-faults`   | Silent and failed decoders recover in a few seconds with one restart each; WebSocket survives 3 dropped connections without `WebSocketStream`; 6 pages survive 12 drops over WebTransport (Chromium).                                                     |
| `npm run verify:live-holes`    | Playback crosses 3 s and 11 s holes, seeks into them land after them, and playback resumes when recording does, with and without sound.                                                                                                                   |
| `npm run verify:live-clips`    | 3 marked ranges: cut aligns to keyframe, clip starts on that frame, duration matches fragment sum, audio aligns within 1 AAC frame, clip mounts on timeline.                                                                                              |
| `npm run verify:live-latency`  | Publish-to-draw latency and catalog clock vs. publisher hand-over (CI also tests `moq-transport-18`).                                                                                                                                                     |
| `npm run verify:live-demo`     | Full demo stack (Chromium): idle before viewer joins, 403 on unsigned URLs, live edge, recording, clip cut, shutdown when idle.                                                                                                                           |
| `npm run verify:live-join`     | Joining after 1 hour recorded (20× speed) draws the full waveform from peaks with zero decoded packets or read samples (CI tests 5 min).                                                                                                                  |

`npm test` covers live transport switching on a fake clock (`packages/live/test/transport.test.ts`), index/files/follower, live API routes and clip cutting (`apps/live-api/test`), recorder fragment parsing (`cargo test`), core open clips, and growing streams in waveform tiles and media cache.

## Limits

- **Local relay only.** Traces run against a local relay (including `moq-transport-18`); Cloudflare's relay is untested ([how to test it](live-demo.md#check-a-relay)).
- **Recording format v2.** Paged index is v2; recorder and readers reject v1.
- **Audibility.** Traces check source mute/pause state, not captured audio output.
- **Codecs.** Requires browser MSE codec support; unsupported browsers fail the read.
