# Long media

An editor for sessions of two or three hours cannot hold each asset as one decoded buffer: three hours of 48 kHz stereo is 4.1 GB of samples. `createMediaCache` in `@lumen-timeline/media` reads decoded audio in chunks through a reader the host writes, keeps it within a byte budget, and loads ahead of the playhead. Both transports take it as `media` in place of `resolveBuffer`, and play each clip as a run of chunk-sized segments that follow the clock at every chunk edge. Waveforms of long streams draw from overviews the host computes once. [Plan](plans/long-media.md)

Run `npm run example:vanilla` and open `/examples/vanilla/long.html` for a three-hour session: two stems under the whole session and 2,400 lines across four speakers, read in ten-second WAV segments behind a bearer token that expires.

## Read media in chunks

The reader is where a host fetches, authenticates and decodes its media. The cache asks it for one chunk at a time, `chunkSeconds` of one stream at a time, on a fixed grid from the stream's first sample:

```js title="host.js"
import { createAudioTransport, createMediaCache } from "@lumen-timeline/media";

export const context = new AudioContext({ sampleRate: 48000 });

const reader = {
  // `request` is { assetId, streamId, assetVersion, sampleRate, start, end } in sample frames.
  async read(request, signal) {
    const index = request.start / (10 * request.sampleRate);
    const response = await fetch(`/media/${request.assetId}/${index}.opus`, { signal });
    if (!response.ok) throw new Error(`${request.assetId} chunk ${index}: ${response.status}`);
    return context.decodeAudioData(await response.arrayBuffer());
  },
};

export const media = createMediaCache({ reader, chunkSeconds: 10, budgetBytes: 256 * 1024 * 1024 });
export const transport = createAudioTransport({ editor, context, catalog, media });
```

- **Frames.** Resolve a buffer whose frame 0 is `request.start`, at `request.sampleRate`. It may end early where the stream does, and never holds more than `end - start` frames. `decodeAudioData` resamples to the context's rate, so a catalog read that way lists the context's rate. A chunk read where a growing stream ended is read again once nothing holds it and a waveform source's `length` reaches past it; `diagnostics().regrown` counts such reads.
- **Sources.** Anything that yields those frames works: segments cut when the media is imported, as above; byte ranges of the original file decoded with WebCodecs `AudioDecoder`, which [`createWebCodecsReader`](#read-mp4-files-by-byte-range) does for MP4 files; or a disk cache in the origin private file system in front of either.
- **Cancellation.** The signal aborts once nothing needs the chunk: no voice plays it, no waveform reads it, no preload holds it and no transport wants it ahead. Two voices or a voice and a waveform that share a chunk share one read.
- **Failures.** A read that throws or rejects is reported to the transport's `onError` for each voice that needed it, and in `subscribe` events. The cache does not keep the failure: the next voice or preload that needs the chunk reads it again. A chunk only wanted ahead is retried after one second, doubling to 30.
- **Catalog.** The transports still plan from the [stream catalog](playback-read-api.md), so each stream's rate and length are known before anything is decoded, from the host's own metadata.

`resolveBuffer` keeps working as before, one buffer and one node per clip. It suits short assets.

## Authenticated sources

The reader owns its requests, so headers, cookies and signed URLs are the host's choice. This reader refreshes an expired bearer token once and retries, and concurrent reads share one refresh. Each attempt keeps the token it sent and clears the shared one only if it is still that token, so a read refused with an old token does not drop the token another read has just fetched:

```js title="reader.js"
let token = null;
let refreshing = null;
const refresh = () =>
  (refreshing ??= fetch("/auth/media-token", { method: "POST" })
    .then((response) => response.json())
    .then((body) => {
      token = body.token;
      return token;
    })
    .finally(() => {
      refreshing = null;
    }));

export function createReader(context) {
  return {
    async read(request, signal) {
      const url = `/media/${request.assetId}/${request.start / (10 * request.sampleRate)}.opus`;
      for (let attempt = 0; ; attempt++) {
        const sent = token ?? (await refresh());
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${sent}` },
          signal,
        });
        if (response.status === 401 && attempt === 0) {
          if (token === sent) token = null;
          continue;
        }
        if (!response.ok) throw new Error(`${url}: ${response.status}`);
        return context.decodeAudioData(await response.arrayBuffer());
      }
    },
  };
}
```

Decoded chunks stay in the cache, so a token that expires later does not affect audio already loaded. A reference `<video>` cannot send headers: give it a signed URL, a cookie with `crossorigin="use-credentials"`, or Media Source Extensions fed by the same authenticated fetches.

## Read MP4 files by byte range

`createWebCodecsReader` is a reader for audio in MP4 and M4A files, the originals as recorded or exported. It reads a file's index once, then fetches only the packets a chunk needs and decodes them with WebCodecs `AudioDecoder`. The host supplies bytes:

```js title="mp4.js"
import { createMediaCache, createWebCodecsReader } from "@lumen-timeline/media";

const reader = createWebCodecsReader({
  // A file per stream. `read(start, end, signal)` resolves bytes start to end.
  async open({ assetId }) {
    const url = `/media/${assetId}.m4a`;
    const head = await fetch(url, { method: "HEAD" });
    return {
      size: Number(head.headers.get("content-length")),
      async read(start, end, signal) {
        const response = await fetch(url, {
          headers: { Range: `bytes=${start}-${end - 1}` },
          signal,
        });
        if (response.status !== 206) throw new Error(`${url}: ${response.status}`);
        return response.arrayBuffer();
      },
    };
  },
});

// The catalog lists each stream at the rate and length the file declares.
const { sampleRate, frames } = await reader.describe({
  assetId: "stem",
  streamId: "main",
  assetVersion: 1,
});
export const media = createMediaCache({ reader });
```

- **Files.** ISO base media files (MP4, M4A, MOV) with their index in a `moov` box (before or after the media) or fragmented MP4 (`sidx` and per-fragment `moof` boxes), plus WebM (`SeekHead`, `Cues` and `Cluster`s) and Ogg (Opus and FLAC, sought by bisection over granule positions). Supported codecs are AAC, Opus and FLAC. The first audio track is read, or the one `trackId(stream)` names; video and other tracks are skipped. Unsupported containers or codecs fail with `ContainerError` (`Mp4Error` is a subclass of `ContainerError`); give those a reader of your own.
- **Frames.** The stream's frames are the ones the file presents: MP4 edit lists, Opus pre-skip / `CodecDelay` and `DiscardPadding`, and Ogg end granules trim encoder priming and trailing padding, and a leading MP4 empty edit reads as silence. A chunk is decoded at the file's own rate, which `describe` reports for the catalog; the cache asks at that rate.
- **Reads.** Opening reads only the index: one 64 KiB read when a `moov` or global `sidx` comes first, up to three for a trailing `moov` or WebM `Cues` + final cluster, and two (head and tail) for Ogg. A chunk reads only its packets (or fragments, clusters or pages) and those decoded before it, merging ranges less than `gapBytes` apart, 64 KiB by default, so audio interleaved with video costs a few requests. Each chunk decodes on its own: AAC from two packets earlier and Opus from 400 ms earlier, where it agrees with one continuous decode within 10⁻⁶; FLAC exactly. AAC coded with perceptual noise substitution decodes that noise differently from each starting point, so its chunks differ from one decode by noise at the codec's own level.
- **Origin private file system.** A `File` is a byte source too: `{ size: file.size, read: (start, end) => file.slice(start, end).arrayBuffer() }`.
- **Browsers.** On macOS, Chromium and Firefox decoded all three codecs and WebKit AAC and Opus; builds without proprietary codecs, as on Linux, may lack AAC. Where a codec is missing, the read fails and the voice reports it, rather than playing silence.

## Load ahead

- **Following the playhead.** Each transport tells the cache which chunks it wants: those under the playhead, then `ahead` seconds after it, 30 by default, then `behind` seconds before it, 5 by default, in that order. It updates the list every 250 ms while playing, and at once when a seek or a pause moves the playhead. Reads for chunks that drop off the list are aborted.
- **Starting with sound.** With a media cache, `play()` and `audition()` wait at `starting` and a playing seek at `seeking` until the chunks of the second after the position are loaded, for at most two seconds. Playback then starts with its first and next chunk, also when it starts just before a chunk edge.
- **Order.** At most `concurrency` reads run at once, 4 by default. A voice about to play reads first, then a waveform, then a preload, then chunks wanted ahead.
- **Preloading.** `media.preload(ranges)` loads stream ranges in sample frames, or the source ranges of planned spans, and keeps them until the returned handle is released. To have a clip ready before it is played, preload its plan:

```js
const range = { start: clip.start, end: clip.start + clip.duration };
const hold = media.preload(editor.read().planAudio(range, catalog).spans);
await hold.settled; // the number of chunks that failed
hold.release();
```

- **What is loaded.** `media.loaded(assetId, streamId, assetVersion)` lists the loaded sample ranges of a stream, merged, for a buffered overlay. `media.subscribe(listener)` hears each chunk that loads, is dropped or fails.

## Memory budget

The cache keeps decoded chunks within `budgetBytes`, 256 MiB by default. A chunk costs its frames times its channels times four bytes: ten seconds of 48 kHz stereo is 3.84 MB, so the default holds about 11 minutes of stereo across all streams. Chunks that a voice plays, a waveform reads or a preload holds are never dropped, even past the budget. Others stay until their room is needed, least recently used first, so seeking back is often warm. Chunks wanted ahead load only while they fit. `media.diagnostics()` reports bytes held and the most ever held, chunks in use, loading and queued, and counts of reads, hits, drops, failures and aborted reads. `media.clear()` drops everything unused.

## Timing

- **Segments.** A clip read through the cache plays as one source node per chunk it crosses. Each segment starts on the output sample where the previous one stopped, and plays exactly the frames of its chunk. Its far edge follows the latest clock anchor: when the clock has moved more than one frame from the segment's nominal length, the segment absorbs the difference, by at most 0.1% of its length, and plays its frames over that length. The video transport's clock therefore stays locked to a stem of any length, and an error never accumulates past one segment.
- **Clock rate.** The video transport estimates how fast the audio device runs against the video from the frames it presents, over the last two minutes, and books at that rate once the frames span ten seconds and the difference is clear of their jitter. Each frame's anchor is the trimmed mean of the last ten seconds of frames, carried to it at that rate. A segment's far edge, twelve seconds ahead when it is booked, then lands within a fraction of the frame timestamps' jitter instead of 12 s × the clock difference, and a whole-stream node from `resolveBuffer` keeps its lock too. `transport.playback().clockRate` reports the rate in use: audio seconds per second of video, 1 until it is known.
- **Clip speed.** A retimed clip read through the cache plays as varispeed: each chunk's frames play over its share of the timeline, faster and higher or slower and lower. A `stretch` engine renders a clip from its whole stream, so it applies only to clips given by `resolveBuffer`.
- **Booking.** Segments are booked two seconds ahead of the playhead, so a long task on the main thread does not open a gap at a chunk edge.
- **Late audio.** A voice whose first chunk arrives after its place on the timeline joins in time and counts a late start. A segment whose chunk arrives after it was due rejoins where playback is and counts an underrun. `transport.playback()` reports booked nodes, seams, clock corrections, late starts, underruns and, on the video transport, phase resets and the latest phase error. `diagnostics(clipId).segments` counts a voice's booked nodes.
- **Frame-exact seeks.** Give the video transport `frameRate`, such as `30000 / 1001`, and a seek asks the element for the middle of the frame that holds the target tick, so floating-point rounding at a frame boundary never shows the previous frame. The target tick itself is presented.

## Waveforms of long streams

A zoomed-out view of three hours covers every sample, and building its tiles would read and decode the whole stream. Give each source an overview instead: min/max pairs the host computes once, when the recording is imported, with `buildPeakOverview(samples, 4096)` or its own tool, and stores beside the media. Columns at least `samplesPerPair` wide draw from the overview and read nothing. Closer views build [tiles](waveforms.md) from samples read through the same cache:

```js title="tiles.js"
import { createWaveformTiles } from "@lumen-timeline/media";
import { media } from "./host.js";

export async function createLongTiles(assetIds) {
  const sources = new Map();
  const tiles = createWaveformTiles({ source: (assetId) => sources.get(assetId) ?? null });
  for (const assetId of assetIds) {
    const response = await fetch(`/media/${assetId}/peaks.f32`);
    const peaks = new Float32Array(await response.arrayBuffer());
    sources.set(
      assetId,
      media.peakSource({
        assetId,
        streamId: "main",
        assetVersion: 1,
        sampleRate: 48000,
        length: 3 * 3600 * 48000,
        overview: { samplesPerPair: 4096, peaks },
      }),
    );
    tiles.invalidate(assetId);
  }
  return tiles;
}
```

## Checks

`npm test` runs `packages/media/test/media-cache.test.ts` and `packages/media/test/long-media.test.ts`:

- chunks on the grid, four reads at a time, progress and merged loaded ranges;
- a budget that drops the least recently used unused chunk and never one in use, and a shared read aborted only when no holder needs it;
- reader failures reported and read again, mismatched buffers refused, a short last chunk accepted, disposal;
- peak sources that read across chunk edges, and a zoomed-out three-hour view drawn from its overview with no read;
- three hours against a video clock that runs 100 ppm slower than the audio device: with chunks, 1,080 contiguous stem segments, no phase reset and a worst phase error of 1.2 ms, in the ten seconds before the clock rate is known, and after the first minute every segment edge within a sample of the video; with one node per clip, one reset, where at the nominal rate it resets every few minutes;
- the same sessions booked at the nominal rate and at the estimated one, at ±100 and 30 ppm and with ±1 and ±4 ms of timestamp jitter, and in `clock-rate.test.ts` the estimate through jitter, seeks and late frames ([measurements](plans/long-media-follow-ups.md#measurements));
- a play, an audition and a playing seek that wait for their audio, loading around a paused playhead, an underrun that rejoins in time, frame-centred seeks and option checks.

`packages/media/test/webcodecs-reader.test.ts` reads the MP4, fragmented MP4, WebM and Ogg fixtures' indexes, edit lists, 64-bit offsets, compact sizes and `sidx`/`Cues`-less fallbacks, and decodes through a fake `AudioDecoder` that trims or misplaces its output.

`npm run verify:webcodecs` reads eight tone fixtures (MP4 FLAC/Opus/AAC, fragmented MP4 Opus/AAC, WebM Opus, and Ogg Opus/FLAC) by range request in Chromium (pass `firefox` or `webkit` to `node examples/vanilla/verify-webcodecs.mjs` for the others): FLAC decodes to the tone exactly, Opus and AAC on the right frame, chunks equal one continuous read, a chunk of AAC interleaved with video reads only its own packets, and a codec the browser lacks fails the read.

`npm run verify:pcm` renders chunked playback through native nodes at 44.1 and 48 kHz, with 256-frame chunks so a stem crosses twelve edges and two touching clips in one chain start mid-chunk, and compares every frame with the sources.

`npm run verify:long` plays the three-hour example in Chromium with eight-second tokens and a 192 MiB budget. Playback starts and ten seeks across the session land with their audio, playback runs on across chunk edges with no underrun or late start, the cache never holds more than its budget, expired tokens are refused and refreshed with no failed read, and the whole session draws from overviews without building a tile. Pass `firefox` or `webkit` to `node examples/vanilla/verify-long.mjs` for the other engines, and `--record` to write the [measurements](measurements/long-media.json). On an Apple M2 Pro in Chromium, a seek to audio not in the cache reached sound in a median of 0.33 s, most of it the example server synthesizing the segment, and one to cached audio in 0.08 s. The JavaScript heap stayed at 6 MB; decoded audio lives outside it.
