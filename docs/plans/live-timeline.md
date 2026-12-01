# A timeline on a live broadcast

**Status.** Proposed. Nothing here is built. [Media transports](../media-transports.md) · [Attach to an existing player](../external-players.md) · [Long media](../long-media.md)

**User outcome.** Someone producing or watching a live broadcast carried over Media over QUIC scrubs back through what has aired, marks a range and exports it as a clip while the broadcast goes on. The ruler grows with the broadcast, the playhead follows the player at the live edge, and a seek into the past lands on the frame the timeline names.

**Starting point.** At `c8e37d6`, after #74 to #76. The view needs one thing from a player, a transport: `snapshot()`, `subscribe(listener)`, `play()`, `pause()` and `seek(tick)`. `createVideoTransport` gives one over a media element, `createMediaCache` reads long media in chunks through a reader the host writes, and `createWebCodecsReader` reads MP4, fragmented MP4, WebM and Ogg audio by byte range. All of them plan from a stream catalog in which every stream's length is known before anything is decoded, so nothing in the engine can follow media that is still being made. The repository has no license file, and every package is `private` at version 0.0.0, so nobody else can install or reuse any of it yet.

## What exists upstream

Checked on 2026-12-01 against the pages under [Sources](#sources).

| Subject                     | State                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The transport specification | `draft-ietf-moq-transport-23`, dated 2026-11-02. The working group's milestone for requesting publication was December 2026, as MoQ Monthly reported on 2026-05-31.                                                                                                                                                                                    |
| moq.dev                     | A relay; gateways for RTMP, SRT, HLS, WebRTC and RTSP; plugins for OBS and GStreamer; `moq-archive`, which records a broadcast to an object store; and `@moq/watch` and `@moq/publish` for browsers, as custom elements and as a JavaScript API. Its libraries speak moq-lite, a subset of the transport, and drafts 14 to 22 of the transport itself. |
| What it lacks for an editor | A timeline. The player's documentation names no way to read the timestamp it presents and no seek: its buffer holds only media ahead of the playhead.                                                                                                                                                                                                  |
| Signals                     | Every `@moq` package exposes its state through `@moq/signals`, which has adapters for React and Solid. None for Vue or Svelte is documented.                                                                                                                                                                                                           |
| Past media on the relay     | Groups other than the latest are kept for 30 seconds by default, and one group is served per request (`GET /fetch/<broadcast>/<track>?group=N`). A fetch in moq-lite is limited to one group.                                                                                                                                                          |
| `moq-archive`               | Writes "duration-cut objects keyed by group, frame, and timestamp" to any `object_store`, prunes them past an optional window, and serves a prefix back as a broadcast. Its documentation does not say the objects are fragmented MP4.                                                                                                                 |
| Timestamps                  | A browser publisher stamps frames with `performance.now()` in microseconds, and the catalog's `clock` maps timestamp zero to wall time. A video group begins with a keyframe.                                                                                                                                                                          |
| Cloudflare's relay          | A beta, free while it lasts. Draft 18 is recommended, and endpoints for drafts 16 and 14 remain. A FETCH is forwarded to the publisher, which must have kept the objects. The connection token is part of the URL path.                                                                                                                                |
| Browsers                    | WebTransport in Chrome and Edge from 97 and in Firefox from 114. moq.dev's client uses it in Firefox from 153, and keeps Safari on its WebSocket fallback although Safari 26.4 ships the API.                                                                                                                                                          |
| Other implementations       | An interoperability runner tested nine in April 2026, among them Meta's moxygen, Google's quiche, imquic and MOQtail. The transport is not what is missing.                                                                                                                                                                                            |

## Decisions

| Question       | Decision                                                                                                                                   | Reason                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Role           | A layer on moq.dev's libraries, not another implementation of the transport.                                                               | What is missing sits above the transport, and the draft still changes.                                                                         |
| First use      | A timeline on a live broadcast: scrub back, mark, clip.                                                                                    | It uses the transports, the media cache and the byte-range reader as they are.                                                                 |
| Where          | This repository: `packages/live`, `apps/recorder` and `apps/live-api`.                                                                     | The same verification scripts and documentation site.                                                                                          |
| The past       | A recorder writes fragmented MP4 and an index to an object store. The timeline reads the live edge over MoQ and the past over HTTP ranges. | The reader and the video transport already play such files, a file format outlasts a transport draft, and clips are cut from the same objects. |
| Hosting        | A local relay for development and CI. Cloudflare's relay and one small container for the public demo.                                      | The recorder connects by QUIC, which a Worker cannot.                                                                                          |
| Clip precision | To the keyframe, without encoding again.                                                                                                   | No encoder on the server, and the timeline can show where the cut will fall.                                                                   |
| Upkeep         | moq.dev's releases are followed for at least six months after the first public release.                                                    | Its documentation says APIs and protocols may change between releases.                                                                         |

## Design

### Packages

| Path                                     | Contents                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `packages/live` (`@lumen-timeline/live`) | The live transport, the catalog of streams that grow, the index client and the reader over the recording.     |
| `apps/recorder`                          | Rust, on moq.dev's crates. It subscribes to a broadcast and writes fragments, peaks and the index.            |
| `apps/live-api`                          | A Cloudflare Worker: the index over HTTP, signed URLs for media, clips, and short-lived tokens for the relay. |

`@moq/watch` and `@moq/net` are peers of `packages/live`. Each release records the versions it was tested with, as the wrappers do for their frameworks.

### One transport, two sources

The view keeps the transport it has. Behind it are two sources.

- **At the live edge**, `Watch.Player` decodes and draws to a canvas, and the transport presents the tick of the frame the player presents. The documentation names no property for that timestamp. The first step finds one. If there is none, exposing it is proposed upstream before anything else is built.
- **In the past**, the recording plays through a media element with `createVideoTransport` as it is, so a seek lands on the frame its tick names, which `verify:external` already checks for other players.

`seek(tick)` inside the recorded range moves to the past. A seek to the end, or a command to go live, returns to the edge. The snapshot gains what a live timeline draws: whether playback is at the edge, and the edge's tick. While the source changes, exactly one of the two is audible, held to the standard of the seek-race target.

Tick zero is the timestamp of the first recorded group. The catalog's clock gives wall time, for labels only.

### Media that grows

This is the change to the engine, and the larger part of the work.

- **Catalog.** A stream may be live: its length is the index's last timestamp, and it grows without a project revision, since a broadcast that continues is not an edit.
- **Clips.** A clip on a live stream may leave its end open, which reads as the stream's current length. A project with an open clip is a later schema; an editor of this schema opens it read-only, as it does today.
- **View.** The ruler extends, and the view follows the edge until the user scrolls away, then stops following until asked.
- **Waveforms.** The recorder writes peaks beside each audio fragment with the Rust kernel of `packages/media/wasm`, so a viewer who joins late draws the past without decoding it. At the edge, tiles are built from the chunks as they arrive, as they are today.

### Recorder and index

- It subscribes to every track of one broadcast and writes one CMAF fragment per group and an initialization segment per track.
- The index has one entry per fragment: its track, group sequence, first timestamp, duration, location, and whether it begins with a keyframe. A gap in the broadcast is an entry too.
- The index is published as a track of the broadcast, so a client learns of new fragments over the connection it already has. It is also read over HTTP, for a client that joins late.
- A retention window prunes old fragments.
- The object store is a directory in development and an S3-compatible bucket in the demo.

Before a recorder is written, `moq-archive` is read to see whether it can be the recorder. If its objects can be read over HTTP by timestamp, the recorder shrinks to configuration and the reader learns one more format.

### Clips

A request names a range. The Worker picks, from the index, the fragments from the keyframe at or before the in point to the out point, rewrites their decode times to start at zero, and writes the initialization segments and the fragments as one fragmented MP4 object. Nothing is decoded. The timeline draws the in point where the cut will fall before the request is made.

Some upload targets refuse fragmented MP4. Writing a file with its index at the front is a follow-up.

### The demo broadcast

The fixture of numbered frames, flashes and beeps, published in a loop from the container, and only while someone is subscribed. It is the demo and the measurement at once.

## Gates

| Check                       | Pass condition                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing checks             | `npm run check` and every browser trace pass unchanged.                                                                                                                                                          |
| The edge follows the player | Over a local relay for ten minutes, the playhead's frame equals the numbered frame on the canvas within one frame.                                                                                               |
| A/V sync at the edge        | Measured from captured output as the A/V sync target is: p95 absolute offset at most one frame at 30 fps.                                                                                                        |
| Latency                     | The delay from publication to display, from the fixture's flashes: median and p95 over the local relay and over Cloudflare's, per browser, with Safari on its fallback reported apart. Reported, with no target. |
| Seeks into the past         | 100 seeded seeks inside the recorded range present the frame of their tick.                                                                                                                                      |
| Changing source             | 100 changes between the edge and the past, mixed with seeks and stalls: once the device has drained, exactly one source is audible.                                                                              |
| Growth                      | A two-hour broadcast on the reference hardware: p95 main-thread frame work at most 8 ms and missed refreshes at most 1%, with memory inside the media cache's budget.                                            |
| Late join                   | A viewer who joins at minute 60 draws the first hour's waveform from recorded peaks and decodes none of it.                                                                                                      |
| Clips                       | A clip's first frame is the keyframe the timeline showed, its length is the sum of its fragments, and its audio starts within one audio frame of its picture.                                                    |
| Recovery                    | A relay connection dropped and restored: the view keeps its position and selection and resumes at the edge, and the index records the gap.                                                                       |
| Engines                     | Chromium, Firefox and WebKit. Where an engine cannot decode, the read fails rather than play something else.                                                                                                     |

## Steps

No pull request has been opened.

| Step | Scope                                                                                                                                                                              | Gate                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| L0   | A license file, chosen by the owner. Versions for the packages, and `private` removed from the ones to publish.                                                                    | A consumer outside the repository installs the packages and imports their public entry points. |
| L1   | An experiment: a local relay, the fixture published, `Watch.Player` on a page, and a read-only transport that follows the edge.                                                    | The edge follows the player. The outcome may be a proposal upstream and nothing else.          |
| L2   | Media that grows: the catalog, open clip ends, the ruler, following the edge, the schema.                                                                                          | Growth, against a synthetic index, and the schema's round trips.                               |
| L3   | The recorder, the index, peaks, the reader over the recording, and the two-source transport.                                                                                       | Seeks into the past, changing source, late join, recovery.                                     |
| L4   | Range marks and clips.                                                                                                                                                             | Clips.                                                                                         |
| L5   | The public demo on Cloudflare's relay, the latency report, and what is generic proposed upstream: signal adapters for Vue and Svelte, and the presented timestamp if L1 needed it. | Latency is published, and the demo is a page of the documentation site.                        |

## Open questions

1. Where `@moq/watch` exposes the timestamp it presents, if it does.
2. Whether `moq-archive` can be the recorder. Its object layout was not read.
3. Whether the past plays through a media element fed with the fragments, or is decoded with WebCodecs onto the edge's canvas. The first reuses `createVideoTransport`; the second has one surface and no change of element.
4. Whether Cloudflare's relay carries moq.dev's clients at draft 18. moq.dev says its clients work against any relay of the transport, and Cloudflare's documentation does not say.
5. Safari. It stays on the WebSocket fallback, and the sources call its WebCodecs less mature.
6. The relay token is part of the URL path, so it reaches access logs. Tokens are short-lived and scoped to watching or publishing; whether that is enough is open.
7. moq.dev's rules for contributions written with coding agents.

## When to stop

Three months after L5 is public, the work either has a sign from outside (an issue or a pull request from someone else, an upstream proposal accepted, downloads rising) or it does not. Without one, nothing beyond this plan starts, and the work left is following moq.dev's releases.

## Not in this plan

- An implementation of the transport.
- Tracks of machine interpretation: speech recognized, translated and synthesized into further audio and caption tracks of the same broadcast. It is the likely next plan, and each demonstration of it costs model calls.
- Cuts at any frame, which need the edges encoded again.
- Editing what viewers see. The timeline edits a project about the broadcast.
- Rights management, advertisement insertion and rendition ladders.

## Sources

- IETF: [the working group's documents](https://datatracker.ietf.org/wg/moq/documents/)
- moq.dev: [documentation](https://doc.moq.dev/), [moq-lite](https://doc.moq.dev/concept/moq-lite.html), [hang](https://doc.moq.dev/concept/hang.html), [`@moq/watch`](https://doc.moq.dev/lib/js/watch.html), [`@moq/publish`](https://doc.moq.dev/lib/js/publish.html), [signals](https://doc.moq.dev/lib/js/signals.html), [the relay's HTTP routes](https://doc.moq.dev/bin/relay/http.html), [the repository](https://github.com/moq-dev/moq) and [`moq-archive`](https://github.com/moq-dev/moq/tree/main/rs/moq-archive)
- Cloudflare: [MoQ](https://developers.cloudflare.com/moq/) and its [feature matrix](https://developers.cloudflare.com/moq/feature-matrix/)
- MoQ Monthly: [issue 1](https://buttondown.com/moqmonthly/archive/moq-monthly-1/), [issue 2](https://buttondown.com/moqmonthly/archive/moq-monthly-2/)
