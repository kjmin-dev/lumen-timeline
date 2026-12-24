# A timeline on a live broadcast

A broadcast carried over [Media over QUIC](https://moq.dev) plays at its live edge in `@moq/watch`'s player. Lumen Timeline puts a timeline under it whose playhead follows the frame the player draws, records the broadcast as it airs, scrubs back through the recording, and cuts a marked range into a clip at keyframes while the broadcast goes on. The ruler grows with the broadcast, and a clip that follows it grows with it, with no project revision.

[Plan](plans/live-timeline.md) · [Running the live demo](live-demo.md) · [Attach to an existing player](external-players.md) · [Long media](long-media.md)

| Piece                                        | What it does                                                                                                                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lumen-timeline/live` (`packages/live`)     | The live transport over two sources; the recording's index, files and HTTP follower; the player that plays the recording through Media Source Extensions; the recorded audio's reader and peaks.                                                |
| `@lumen-timeline/live/moq`                   | `createMoqEdge`, which plays the broadcast with `@moq/watch` and reports the frame on screen, and `followIndexTrack`, which follows the recorder's index over the same relay connection. Its peers are `@moq/watch` 0.6.6 and `@moq/net` 0.4.8. |
| `apps/recorder`                              | Rust, on `moq-net` 0.3.24 and `moq-tokio` 0.19.38. Subscribes to a broadcast and writes each group as a CMAF fragment, an index and waveform peaks to a directory or an S3-compatible bucket.                                                   |
| `apps/live-api` (`@lumen-timeline/live-api`) | A fetch handler that runs in Node and in a Worker: the manifest, the index, media and peaks by byte range, signed access, and clips cut at keyframes.                                                                                           |
| `apps/live-demo`                             | The broadcaster behind the documentation site's live page: it publishes the fixture and records it only while someone watches.                                                                                                                  |
| `examples/live`                              | The relay, the fixture and the recorder in one command, the pages, and the traces that verify them.                                                                                                                                             |

## Run it

```sh
npm run build                 # the packages
npm run build:recorder        # cargo build --release of apps/recorder
npm run moq:tools             # moq-relay 0.17.18 and moq 0.14.18, checked against pinned SHA-256s
npm run build:live            # the example pages, with Vite
npm run live                  # a relay, the fixture, the recorder and the server; prints the page's URL
```

`npm run live` starts a relay on `localhost:4470` with a generated certificate, which the browser trusts through its fingerprint, and publishes the fixture into it: numbered frames at 30 fps, a white flash and a 1 kHz beep at the start of every second, encoded with ffmpeg and published with `moq import fmp4`. The frame number is drawn in binary in the lower half of the picture, so a trace reads which frame any surface shows from its pixels. The recorder writes into a temporary directory, which the server's live API reads. ffmpeg and a Rust toolchain of 1.95 or later must be installed.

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

- **The clock.** `@moq/watch`'s `Player` reports `renderer.out.timestamp`, the media timestamp of the frame it drew, in the animation frame it drew it. The edge presents that timestamp. `origin` is the timestamp of tick zero, in microseconds; a recording names it, the first recorded video group.
- **Paused.** Pausing at the edge holds the frame on screen. With a recording attached, the held frame is a position in the recording, so a later play continues from it rather than jumping to the edge.
- **Sound.** The edge's `setMuted` and `setPaused` drive the player's own signals. The live transport mutes one source before it unmutes the other.
- **Stalls.** `@moq/watch` does not come back by itself from a video decoder that failed or went silent, so the edge starts the player again after three seconds without a frame while it plays, is visible and is connected to a live broadcast. A restart that does not help is repeated after twice as long, up to every 30 seconds. `edge.restarts()` counts them. `watchStall` is the same watch for an edge source over another player.
- **WebSocket.** Where QUIC is blocked the connection runs over WebSocket. The page has no `WebSocketStream` while an edge is open: Chromium 156 to 159 crash the page when the peer of one goes away with a write in flight. `edge.close()` puts it back.

## The recording

The recorder subscribes to every CMAF track of the broadcast's catalog and writes, under `--out`, a directory or `s3://<bucket>/<prefix>`:

| File                        | Contents                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manifest.json`             | Each track's kind, codec, timescale and initialization segment, and `origin`, the timestamp of the first recorded video group, which is tick zero. `peaks` names the audio track the peaks summarise and their layout, and `index` how many entries an index page holds and the first page kept.                                                                                           |
| `media/<track>/<group>.m4s` | One group's frames, which are CMAF fragments, written as one fragment file. With the initialization segment it is a playable fragmented MP4.                                                                                                                                                                                                                                               |
| `peaks/<track>/<page>.f32`  | Min/max pairs of 1,024 samples of the decoded audio from tick zero, 8,192 to a page, as `buildPeakOverview` lays them out. A pair with no sample holds +∞ and −∞.                                                                                                                                                                                                                          |
| `index/<page>.jsonl`        | One JSON entry per line, numbered by `seq`: each fragment with its group, decode time, timestamp, duration and whether it begins with a keyframe; each gap; and each retention prune. A page holds 256 entries: entry `seq` is in page `seq / 256`, rounded down. A full page never changes, and the last is written again as it fills, since an object in a bucket cannot be appended to. |

```sh
lumen-recorder --connect https://relay.example.com/anon --broadcast studio/show.hang --out recordings/show \
  [--index studio/show.index] [--retain 7200]
```

- **A bucket.** `s3://` takes its credentials and endpoint from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_ENDPOINT_URL`, so it writes to R2 as to S3. An entry is written, and published on the index track, only once its fragment is stored. Writes that fail are tried again until they succeed and are held in memory meanwhile, so a long outage of the bucket costs memory.
- **Restarting.** A recorder started again on the same `--out` continues the recording's index. Peak pages it had begun are written again from where it resumed.
- **The index track.** Each entry is also published as a group of the track `index.jsonl` of the broadcast `--index`, by default the broadcast's name with `.index` for `.hang`, so a viewer learns of a new fragment over the connection it already has. `followIndexTrack` reads it; a hole in the sequence it receives sends the page back to the HTTP index.
- **Gaps.** A hole between a track's fragments becomes a `gap` entry once nothing can fill it: no group older than the recorder's 30-second subscription age can still arrive. A group that arrives late, as one the publisher held while the relay was away, fills its hole before it is reported.
- **Reconnection.** After a relay drops its connections, the recorder reconnects and subscribes from the group after the newest it recorded, which the relay still holds if it was published while the recorder was away. A connection that gives up is replaced.
- **Retention.** `--retain <seconds>` deletes fragments and peak pages that ended longer ago than that and records a `prune` entry. Index pages whose entries are all older go with them.

The live API serves a directory of recordings under `/api/recordings/<name>/`: `manifest.json`; `index?after=<seq>&wait=<ms>`, which answers with the entries after `seq` and, in Node, holds the request until one exists; `media/…`, `peaks/…` and `clips/…` with byte ranges; and `POST clips`. `createLiveApi({ store })` takes any object store with `get(key, range)` and `put(key, bytes)`: `directoryStore` in Node, `bucketStore` over an R2 binding in the Worker. `GET /api/time` answers `{ now }`, the server's clock, and `maxClip` limits a clip's length.

A Worker answers an index request at once rather than hold it, so `followRecording` leaves `poll` milliseconds between requests that bring nothing, two seconds by default. New entries still arrive over the index track as they are written.

### Signed access

With `access: { key }`, the live API refuses a recording's objects with 403 unless the URL carries a signature. `GET /api/recordings/<name>/access` answers `{ query, expires, relay }`: a query for the end of each of that recording's URLs, good for ten minutes by default, and the relay to watch at when `access.relay` names one. `access.authorize(request, recording)` decides who is given it; without it, everyone is.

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

The follower asks again two thirds into what it was given, and when a request is refused. `recording.url(key)` signs with the newest. The signature covers one recording and its expiry, not one object.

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

- **Seeks.** A seek inside the recording plays the recording through the media element, and presents the frame of the tick asked for. A seek to the edge, or within `edgeMargin` of it (one second by default), returns to the edge, as `goLive()` does. A seek that is neither rejects with a `RangeError`.
- **Catching up.** Playback in the recording that reaches the edge returns to it.
- **One source audible.** The source going away is muted, and paused, before the one taking over is unmuted. A play that a pause interrupted resolves rather than rejects.
- **Buffering first.** The player appends each track's fragments ahead of the playhead as it moves and as the recording grows, nearest first, and keeps the last seconds it passed. It does not fill in what is missing behind the playhead, since WebKit can paint frames appended there just after a seek; a seek back fetches them. Before a seek moves the element, `prepare(tick)` appends the fragments at the target and waits for them: a Media Source of infinite duration can seek only within what it holds, and a seek past that lands at its end. A seek still buffering when a newer one arrives never moves the element. From then until the target's frame is presented, or half a second after the seek lands if none is, the buffers are left alone, and a fragment still on its way that the seek passes over is dropped.
- **The element's time.** The element's zero is tick zero: each buffer's `timestampOffset` is minus the origin, a microsecond short of it, since the origin is rounded to the microsecond and a first frame at a negative time would be dropped with its group.
- **Holes.** Playback that stops in a hole of the recording jumps to the next fragment.

The snapshot carries `source` (`"edge"` or `"past"`), `live: { edgeTick, atEdge }` and `recorded`. The [timeline view](vanilla-timeline.md#a-live-transport) reads `live`: its ruler extends to the edge and it follows the edge until the user pans away.

## Waveforms

`createRecordingAudio({ index, url })` gives the recorded audio two ways:

- **Peaks.** `overview()` is the recorder's peaks from tick zero, fetched page by page as the index reports them complete. A waveform column of 1,024 samples or more draws from it and reads no samples, so a viewer who joins an hour in draws the hour without decoding it.
- **Samples.** `reader` decodes, with WebCodecs, only the fragments a media cache's chunk covers and the one before, for the decoder to warm up. A closer view and the project's audio read through it. The media cache reads a chunk again that it read where the recording ended, once the recording has grown past it.

`diagnostics()` counts packets decoded and peak pages fetched.

## Range marks and clips

The example marks a range at the playhead and shows it as a region marker. The timeline draws the in point where the cut will fall: the keyframe fragment at or before it, from `index.keyframeAtOrBefore`. `POST /api/recordings/<name>/clips` with `{ start, end }` in microseconds from tick zero cuts the clip:

- The video fragments from the keyframe at or before `start` up to the first that starts at or after `end`, with nothing decoded. A range across a gap is refused with 409, and one past what is recorded with 416.
- The audio of the same span, from its first sample at or after the picture's start, so it starts within one AAC frame of the picture.
- Both tracks' initialization segments become one movie, video as track 1 and audio as track 2; each fragment's decode time moves to start at zero and its sequence number is renumbered; the parts interleave in time order. The result is one fragmented MP4 object, `clips/<id>.mp4`.

The answer names the clip's object, its start and end, the fragments it holds and the audio's offset. The example adds the clip to its clip track where it was cut.

## Latency

`createLatencyMeter({ subscribe, publishedAt })` measures how long after its publication each frame is drawn, and reports the median and the 95th percentile of the newest 1,800 frames. `edge.publishedAt()` is when the frame on screen was published, from the clock the publisher puts in the broadcast's catalog. The publisher's clock and the viewer's differ, so `estimateClockOffset(new URL("/api/time", api))` compares the viewer's with the server's, to within half the quickest round trip; what is left is how far the server's clock is from the publisher's.

`npm run verify:live-latency` measures it over a local relay, where both clocks are one machine's, and holds the catalog's clock against the moment each frame was really handed to the publisher. They agree within 6 ms.

| Relay                      | Engine   | Wire         | Protocol         | Frames | Median | p95    |
| -------------------------- | -------- | ------------ | ---------------- | ------ | ------ | ------ |
| `moq-relay` 0.17.18, local | Chromium | WebTransport | moq-lite         | 1,201  | 48 ms  | 60 ms  |
| `moq-relay` 0.17.18, local | Chromium | WebTransport | moq-transport-18 | 1,201  | 127 ms | 142 ms |

From the hand-over to the publisher until the animation frame that drew the frame, on a four-core Linux container with headless Chromium. Encoding before it and the display after it are not included. Cloudflare's relay is not measured yet, and Safari is not either.

The 80 ms between the rows is the player's own buffer. With the round trip the relay reports over moq-lite, `@moq/watch` holds back 1.25 times it, and at least 20 ms; moq-transport reports none, and it holds back 100 ms. `createMoqEdge({ delay })` sets another in milliseconds.

## Over draft 18 of the IETF's transport

Cloudflare's relay speaks moq-transport, not moq.dev's moq-lite. The same clients speak both: `MOQ_LISTEN_VERSION=moq-transport-18` holds the local relay to that draft, and the publisher, the recorder and the page then negotiate it. The edge, seeks into the recording, clips and the index track pass their traces over it. One thing is weaker: `moq-net` cannot ask a relay for groups already published before draft 20, so what airs while the recorder is reconnecting is lost, and stays a gap. A relay down 3 s cost 5.9 s of the recording.

## Verify it

Each trace starts its own relay, fixture, recorder and server, and takes an engine: `chromium`, `firefox` or `webkit`. CI runs every trace in every engine on main. On a pull request it runs them all in Chromium, and in Firefox and WebKit the three that go through the engine's media and transport: following the edge, recovering from a dropped relay and coming back from faults.

| Command                        | What it checks                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run verify:live-edge`     | On every animation frame, the playhead names the numbered frame on the player's canvas within one frame. `--minutes 10` for the gate.                                                                                                                                                                                                                                                                             |
| `npm run verify:live-growth`   | A synthetic recording of two hours grows under a following view: see [the timeline guide](vanilla-timeline.md#a-live-transport).                                                                                                                                                                                                                                                                                  |
| `npm run verify:live-past`     | 100 seeded seeks into the recording, and 40 back to media the player had let go of, present the frame of their tick and no other but the one before the seek; 40 bursts of five seeks end on the frame of the last; 100 seeded changes of source mixed with seeks and with fragment requests stalled at random never leave both sources audible, and leave exactly one audible, the one presented, while playing. |
| `npm run verify:live-recovery` | The relay drops every connection and comes back, once while the view follows and once after a pan: the selection and position are kept, playback resumes at the edge, and every hole in the recording is a gap in the index, and every gap a hole.                                                                                                                                                                |
| `npm run verify:live-faults`   | A video decoder that goes silent, and one that fails, each cost the picture a few seconds and one restart; over WebSocket the edge plays on after each of three dropped connections, with no socket through the browser's `WebSocketStream`.                                                                                                                                                                      |
| `npm run verify:live-clips`    | Three ranges marked on the timeline: the cut drawn at the keyframe, the clip's first frame that keyframe's, its length the sum of its fragments, its audio within one AAC frame of its picture, and the clip on the timeline.                                                                                                                                                                                     |
| `npm run verify:live-latency`  | The delay from publication to display, by the broadcast's clock, and that clock against when each frame was handed to the publisher. CI also runs it over moq-transport-18.                                                                                                                                                                                                                                       |
| `npm run verify:live-demo`     | The documentation site's demo over its whole stack: nothing on the air before a reader starts, unsigned URLs refused, the edge, the recording and a clip, and the broadcast ending when nobody watches. In Chromium.                                                                                                                                                                                              |
| `npm run verify:live-join`     | A viewer who joins once an hour is recorded, at 20 times real time, draws the hour's waveform from recorded peaks with no packet decoded and no sample read. CI joins at five minutes.                                                                                                                                                                                                                            |

`npm test` covers the live transport's changes of source on a fake clock (`packages/live/test/transport.test.ts`), the index, its files and its follower, the live API's routes and clips cut from a recorded fixture (`apps/live-api/test`), the recorder's fragment parser (`cargo test`), open clips in the core and growing streams in the waveform tiles and the media cache.

## Limits

- **One relay, locally.** The traces run a local relay, also held to the draft Cloudflare's relay speaks. Cloudflare's own is untested; [Running the live demo](live-demo.md#check-a-relay) shows how to run them over it.
- **Recordings of the first format.** The index in pages is version 2 of the recording. The recorder and the readers refuse version 1.
- **Audibility** in the traces is each source's mute and pause state, not captured output.
- **Codecs.** The recording plays where Media Source Extensions take its codecs; a browser that cannot fails the read rather than playing something else.
