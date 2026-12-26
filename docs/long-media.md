# Long media

Multi-hour sessions cannot fit whole decoded buffers in RAM (3 h of 48 kHz stereo = 4.1 GB). `createMediaCache` (`@lumen-timeline/media`) fetches decoded chunks via a host reader within a byte budget and loads ahead. Both transports accept `media` instead of `resolveBuffer`, playing clips as chunk-sized segments locked to the clock at every edge. Long-stream waveforms read precomputed overviews. [Plan](plans/long-media.md)

Run `npm run example:vanilla` and open `/examples/vanilla/long.html` for a 3-hour demo: two full-length stems and 2,400 lines across four speakers, read in 10 s WAV segments behind an expiring bearer token.

## Read media in chunks

The reader fetches, authenticates, and decodes one fixed-grid `chunkSeconds` slice per stream:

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

- **Frames.** Return a buffer whose frame `0` is `request.start` at `request.sampleRate` (may end early at stream end; never exceeds `end - start`). `decodeAudioData` resamples to the context's rate, so list that rate in the catalog. A chunk at a growing stream's end re-reads once unused when a waveform source's `length` passes it (`diagnostics().regrown`).
- **Sources.** Use pre-cut import segments, byte-range WebCodecs decoding via [`createWebCodecsReader`](#read-mp4-files-by-byte-range) (MP4), or an OPFS disk cache in front of either.
- **Cancellation.** `signal` aborts once no voice, waveform, preload, or lookahead needs the chunk. Shared chunks share one read.
- **Failures.** Errors report to `onError` per waiting voice and to `subscribe`. Failures are not cached: the next voice or preload retries; lookahead-only chunks, and one a playing clip waits for, retry after 1 s, doubling to 30 s. The clip reports a failed chunk once, plays out what is booked, and rejoins when the chunk loads or playback passes it; so does a chunk that ends early, which is not read again.
- **Catalog.** Transports still plan from the [stream catalog](playback-read-api.md) (rates and lengths known before decode).

`resolveBuffer` stays available for short assets (one buffer and node per clip).

## Authenticated sources

Readers own headers, cookies, and signed URLs. Below, expired bearer tokens refresh once with shared single-flight refresh; each attempt clears the shared token only if it still matches what it sent, so a stale 401 never wipes a fresh token:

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

Cached decoded chunks survive later token expiry. `<video>` cannot send headers: use signed URLs, cookies with `crossorigin="use-credentials"`, or Media Source Extensions fed by the same fetches.

## Read MP4 files by byte range

`createWebCodecsReader` indexes MP4/M4A originals once, fetches only needed packet ranges, and decodes via WebCodecs `AudioDecoder`:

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

- **Files.** ISO BMFF (MP4, M4A, MOV with leading/trailing `moov` or fragmented `sidx`/`moof`), WebM (`SeekHead`, `Cues`, `Cluster`s), and Ogg (Opus/FLAC via granule bisection). Codecs: AAC, Opus, FLAC. Reads the first audio track or `trackId(stream)`, skipping video/other tracks. Unsupported containers/codecs throw `ContainerError` (`Mp4Error` subclasses it).
- **Frames.** Exposes presented frames: MP4 edit lists, Opus pre-skip/`CodecDelay`/`DiscardPadding`, and Ogg end granules trim priming/padding; leading MP4 empty edits read as silence. Decodes at the file's rate (reported by `describe`).
- **Reads.** Opening reads only the index: one 64 KiB read (leading `moov`/global `sidx`), up to 3 (trailing `moov` or WebM `Cues` + final cluster), or 2 (Ogg head/tail); [unindexed files](#read-mp4-files-by-byte-range) take more. Chunk reads fetch only needed packets/fragments/clusters/pages plus preroll, coalescing gaps < `gapBytes` (default 64 KiB). Independent preroll: AAC 2 packets, Opus 400 ms (matches continuous decode within 10⁻⁶), FLAC exact. AAC with perceptual noise substitution varies at codec noise level across start points.
- **Gaps.** Audio keeps the file's timing: a late start or a gap between packets reads as silence, and a gap never fails the chunk. Timestamps that stray under 15 ms, as recorders' do, leave no hole.
- **Unindexed files.** Exact lengths can cost more opening reads. Fragmented MP4 with a `sidx` for another track only: one 4 KiB read (more for a large `moof`) per fragment back to the track's last. Without a `sidx`, one per `moof`. WebM with unknown-size clusters (`MediaRecorder`) or few `Cues`: one or two reads of 256 KiB to 1 MiB from the end, or up to 16 when the audio stops early, past which it reads as silence to the file's end. Chunk reads then search for clusters in stretches over 1 MiB, halving each time, and keep what they find. Without `Cues` but with known sizes, one 4 KiB read per cluster. When neither `size` nor the WebM segment gives the end, the whole file is read once to find it.
- **Damaged files.** A WebM shorter than it declares, a truncated cluster, or an MP4 packet count the file cannot hold throws `ContainerError` rather than ending early or exhausting memory.
- **Origin private file system.** Wrap a `File` as `{ size: file.size, read: (start, end) => file.slice(start, end).arrayBuffer() }`.
- **Browsers.** On macOS, Chromium and Firefox decode all three codecs; WebKit decodes AAC and Opus. Builds without proprietary codecs (e.g., Linux) may lack AAC; missing codecs fail the read instead of playing silence.

## Load ahead

- **Following the playhead.** Transports request the playhead chunk, then `ahead` (default 30 s), then `behind` (default 5 s), refreshing every 250 ms while playing and immediately on seek/pause. Dropped chunks abort.
- **Starting with sound.** With `media`, `play()`/`audition()` wait in `starting` and playing seeks wait in `seeking` for the next 1 s of audio (up to 2 s), starting with both first and next chunk even near an edge.
- **Order.** `concurrency` defaults to 4. Priority: imminent voice, waveform, preload, lookahead.
- **Preloading.** `media.preload(ranges)` loads sample-frame ranges or planned spans and pins them until `release()`:

```js
const range = { start: clip.start, end: clip.start + clip.duration };
const hold = media.preload(editor.read().planAudio(range, catalog).spans);
await hold.settled; // the number of chunks that failed
hold.release();
```

- **What is loaded.** `media.loaded(assetId, streamId, assetVersion)` returns merged loaded sample ranges for overlays. `media.subscribe(listener)` emits load, drop, and fail events.

## Memory budget

Default `budgetBytes` is 256 MiB. Chunk cost = frames × channels × 4 B (10 s of 48 kHz stereo = 3.84 MB, ~11 min total). Chunks held by voices, waveforms, or preloads are never evicted (even past budget); unused chunks evict LRU. Lookahead loads only while fitting. `media.diagnostics()` reports held/peak bytes, in-use/loading/queued chunks, and read/hit/drop/fail/abort counts. `media.clear()` drops unused chunks.

## Timing

- **Segments.** Cached clips play one source node per chunk, starting on the previous stop sample and playing exact chunk frames. If the clock drifts >1 frame from nominal length, the far edge absorbs the delta (capped at ±0.1%) so error never accumulates past one segment.
- **Clock rate.** Video transport estimates audio-vs-video rate over the last 2 min of presented frames, applying it once frames span ≥10 s and drift exceeds jitter. Each anchor uses the 10 s trimmed mean carried at that rate, keeping 12 s-ahead segment edges within a fraction of jitter (instead of 12 s × drift) and keeping whole-stream `resolveBuffer` nodes locked. `transport.playback().clockRate` reports audio seconds per video second (`1` until known).
- **Clip speed.** Cached retimed clips play varispeed. `stretch` requires a full stream, so it applies only to `resolveBuffer`.
- **Booking.** Segments book 2 s ahead to avoid main-thread stalls at chunk edges.
- **Late audio.** Late first chunks join in time (late start); late mid-clip segments rejoin at the playhead (underrun). `transport.playback()` reports booked nodes, seams, clock corrections, late starts, underruns, and (video) phase resets and latest phase error. `diagnostics(clipId).segments` counts a voice's booked nodes.
- **Frame-exact seeks.** With `frameRate` (e.g., `30000 / 1001`), seeks target the frame midpoint to avoid boundary rounding while presenting the target tick.

## Waveforms of long streams

Compute a min/max overview once on import with `buildPeakOverview(samples, 4096)` (or your own tool) so zoomed-out views never decode 3 h of audio. Columns ≥ `samplesPerPair` draw from the overview with zero reads; closer zooms build [tiles](waveforms.md) through the same cache:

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

- grid chunks, 4 concurrent reads, progress, merged loaded ranges;
- LRU eviction sparing in-use chunks; shared reads aborting only when unheld;
- error reporting/retry, mismatched buffer rejection, short last chunk, disposal;
- cross-chunk peak sources; zero-read 3 h overview;
- 3 h vs a 100 ppm slower video clock: chunked plays 1,080 contiguous stem segments, 0 phase resets, 1.2 ms worst phase error (in the first 10 s before clock rate settles), ≤1 sample edge error after 1 min; whole-clip hits 1 reset (vs every few minutes at nominal rate);
- nominal vs estimated rate at ±100 and 30 ppm with ±1 and ±4 ms jitter; `clock-rate.test.ts` covers jitter, seeks, and late frames ([measurements](plans/long-media-follow-ups.md#measurements));
- play/audition/playing-seek audio gating, paused lookahead, underrun rejoin, frame-centred seeks, option checks.

`packages/media/test/webcodecs-reader.test.ts` checks MP4, fragmented MP4, WebM, and Ogg indexes, edit lists, 64-bit offsets, compact sizes, `sidx`/`Cues`-less fallbacks, unknown-size clusters, sparse `Cues`, gaps, late starts, another track's `sidx`, QuickTime AAC, impossible packet counts, and a fake `AudioDecoder` that trims or misplaces output.

`npm run verify:webcodecs` tests 8 tone fixtures (MP4 FLAC/Opus/AAC, fragmented MP4 Opus/AAC, WebM Opus, Ogg Opus/FLAC) by range request in Chromium (`firefox` or `webkit` via `node examples/vanilla/verify-webcodecs.mjs`): exact FLAC, frame-accurate Opus/AAC, chunk equals continuous read, AAC+video reads only audio packets, a missing fragment reads as silence, unknown-size clusters read the same, missing codec fails.

`npm run verify:pcm` checks native chunked playback at 44.1 and 48 kHz (256-frame chunks, 12 stem edges, 2 touching clips starting mid-chunk) against sources.

`npm run verify:long` runs the 3 h demo in Chromium (8 s tokens, 192 MiB budget): startup, 10 seeks with audio, 0 underruns/late starts across edges, budget respected, token refresh with 0 failed reads, zero-tile overview draw (`firefox` or `webkit` via `node examples/vanilla/verify-long.mjs`; `--record` writes [measurements](measurements/long-media.json)). Apple M2 Pro / Chromium: uncached seek to sound 0.33 s median (mostly server synthesis), cached 0.08 s, JS heap flat at 6 MB (decoded audio lives outside JS heap).
