# Follow the clock's rate and read MP4 by byte range

**Status.** Delivered in [#72](https://github.com/kjmin-dev/lumen-timeline/pull/72). The first two [long media follow-ups](long-media.md#follow-ups). [Long media](../long-media.md) · [Media transports](../media-transports.md)

**User outcome.** A dubbing editor's stems stay within a fraction of a millisecond of the picture however far the audio device's clock is from the video's, not only within 12 s × the difference. A host whose media is ordinary MP4 or M4A files, on a server that answers range requests or in the origin private file system, gives the media cache a reader that fetches only the packets each chunk needs and decodes them with WebCodecs, without writing a demuxer.

**Starting point.** After #68. The video transport anchors every presented frame to the audio clock and books each ten-second segment two seconds ahead, assuming the clocks run at the same rate. Its far edge therefore lands 12 s × the difference from where the video will be: 1.2 ms at 100 ppm, plus the latest frame's timestamp jitter, since one frame places the anchor. A whole-stream node booked once drifts at the full difference until the phase check books it again, every few minutes at 100 ppm. A host with MP4 files has to demux them itself to answer a chunk's sample range.

## Clock rate

- **Estimate.** Each presented frame gives a point: the frame's media time over the transport's speed, and the audio-context time it was presented at. A least-squares slope over the last two minutes of points is the audio device's seconds per second of video. A seek, a stall or a pause starts a new run with its own offset, so runs share one slope and keep their own intercepts. Points more than five scaled median deviations from a first fit, such as a frame presented late after a long task, are left out of a second.
- **When it applies.** Not before the runs span ten seconds of video; not when the difference is within one part per million or three standard errors of none; not past 0.1%, which segments could not follow and no oscillator is off by. The estimate survives seeks, since the clocks keep their rate.
- **Anchor.** A frame's anchor is the trimmed mean of the current run's last ten seconds of frames, each carried to it at the estimated rate. A run's first frame anchors at its own time.
- **Booking.** The scheduler's anchor carries the rate. Output times and node rates use the transport's speed over it, so segment edges, a final stop and a whole-stream node all follow the video's pace. `playback().clockRate` reports it; the audio transport is its own clock and reports 1.

## WebCodecs reader

- **Index.** `createWebCodecsReader({ open })` reads the `moov` box of an ISO base media file through the host's `ByteRangeSource`: 64 KiB first, then one header at a time, so an index after the media costs three reads. It reads the first audio track or `trackId(stream)`: the sample tables (`stts`, `stsc`, `stsz` or `stz2`, `stco` or `co64`), the edit list, `roll` sample groups and the codec configuration. AAC (`esds`), Opus (`dOps`, given to the decoder as an identification header with its pre-skip left to the edit list) and FLAC (`dfLa`). Fragmented files, edit lists with more than one media edit or a rate other than 1, and other codecs fail with `Mp4Error`.
- **Frames.** Frame f of the stream is media time f − empty frames + the first edit's media time, so an encoder's priming and padding are trimmed and leading empty edits read as silence. `describe(stream)` gives the catalog the rate, channels, codec and presented frames.
- **A chunk.** The packets that cover its frames, and those of the pre-roll before them, are read in byte ranges merged across gaps of at most `gapBytes` (64 KiB) and decoded with a new `AudioDecoder`. Each decoded block lands where its timestamp says, so a decoder that hides priming or holds output cannot shift samples; a frame no block covers fails the read. Aborting stops the reads and closes the decoder.
- **Pre-roll.** AAC two packets; FLAC none; Opus 400 ms. RFC 7845 asks for 80 ms, and an Opus chunk decoded from 80 ms earlier differed from one continuous decode by up to 3.9 × 10⁻³ on a sine of amplitude 0.125, an audible step at chunk edges; from 160, 200, 300 and 400 ms the largest difference was 5.3 × 10⁻⁴, 1.2 × 10⁻⁴, 3.6 × 10⁻⁶ and 9 × 10⁻⁸. A file's own `roll` distance is used when larger.

## Gates

| Check            | Pass condition                                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing tests   | Every unit and probe test passes unchanged except the drift baseline, which now books at the nominal rate explicitly.                                                                                                                                                                                                                                                         |
| Estimator        | `clock-rate.test.ts`: equal clocks give exactly 1; nothing applies before ten seconds; ±100 and 40 ppm with ±2 ms of jitter, a seek every 23 s and a frame 40 ms late in every 97 are found within four standard errors and 10 ppm; the rate is per second of video at 2×; a difference past 0.1% is not applied; repeated frames carry no rate.                              |
| Booking          | `long-media.test.ts`, each session played at the nominal rate and at the estimated one: segment edges after the first minute within two samples at ±100 and 30 ppm, and within a quarter of the timestamp jitter at ±1 and ±4 ms; the three-hour session with no reset; a whole-stream node that resets once, against 30 or more.                                             |
| Index and reader | `webcodecs-reader.test.ts`: the fixtures' indexes; header walks; edit lists with empty edits, 64-bit offsets and compact sizes; the rejections; byte ranges; a fake decoder that trims its first block or decodes at another rate; an index read once per asset version and not kept after a failure; abort; a media cache filled through the reader.                         |
| Browser          | `npm run verify:webcodecs` in Chromium, Firefox and WebKit: FLAC equal to the tone it encodes, Opus and AAC on the right frame, chunks equal to one read (FLAC exactly, the others within 3 × 10⁻⁵), a one-second chunk reading under half the file, an AAC chunk reading exactly its packets between video, a cache preload, an abort, and a refused codec failing the read. |
| Traces           | The existing traces that use the transports pass in all three engines.                                                                                                                                                                                                                                                                                                        |

## Measurements

Booked error at a segment's far edge after the first minute, from `long-media.test.ts` on a fake clock, 20 minutes of ten-second segments:

| Audio device vs video | Frame timestamps | Nominal rate, worst / rms | Estimated rate, worst / rms |
| --------------------- | ---------------- | ------------------------: | --------------------------: |
| +100 ppm              | exact, 2 fps     |          1.208 / 1.208 ms |                    0 / 0 ms |
| −100 ppm              | exact, 2 fps     |          1.208 / 1.208 ms |                    0 / 0 ms |
| +30 ppm               | exact, 2 fps     |          0.367 / 0.358 ms |            0.029 / 0.017 ms |
| +100 ppm              | ±1 ms, 30 fps    |          2.208 / 1.548 ms |            0.146 / 0.044 ms |
| +100 ppm              | ±4 ms, 30 fps    |          5.167 / 3.061 ms |            0.604 / 0.176 ms |

The +30 ppm residue is the rounding of segment lengths to whole samples. A three-hour stem played as one node resets once, before the first estimate, instead of 30 or more times.

The WebCodecs reader on an Apple M2 Pro, headless, decoding the 4.5-second tone fixtures by range request ([raw results](../measurements/webcodecs-reader.json)):

| Fixture                 | Against the tone, rms per channel | Chunks against one read | One-second chunk read | Chromium 156 | Firefox 157 | WebKit 27.2 |
| ----------------------- | --------------------------------- | ----------------------- | --------------------- | -----------: | ----------: | ----------: |
| FLAC, 48 kHz, 169 KB    | 0, exact                          | equal                   | 42,917 bytes          |       3.2 ms |      3.0 ms | not decoded |
| Opus, 48 kHz, 72 KB     | 2.0 / 2.5 × 10⁻³                  | within 9.1 × 10⁻⁷       | 22,305 bytes          |       3.3 ms |      5.0 ms |      6.0 ms |
| AAC-LC, 44.1 kHz, 60 KB | 9.4 / 8.1 × 10⁻³                  | equal                   | 13,069 bytes          |       7.4 ms |      4.0 ms |      3.0 ms |

The engine columns are the median time to read and decode a chunk; the errors agree across engines to two significant figures. WebKit's `AudioDecoder` reports FLAC unsupported and fails to decode it; the read fails rather than return audio.

AAC coded with perceptual noise substitution decodes its substituted noise from a generator whose state depends on where decoding started, so a chunk of such a stream differs from one continuous read by noise at the codec's own level, 1.1 × 10⁻² at most in FFmpeg's default encoding of the tone, still on the right frame. The fixture is encoded without it so that chunks can be compared exactly.

## Follow-ups

- Fragmented MP4, read from `sidx` and each fragment's `moof`. Delivered: `createWebCodecsReader` indexes `sidx` (global, hierarchical or chained) with a `moof`-walk fallback and loads each fragment's `moof` on demand.
- WebM and Ogg containers, which index by time rather than by sample. Delivered: `createWebCodecsReader` auto-detects WebM (`SeekHead`, `Cues`, `Cluster`s, `DiscardPadding`) and Ogg (CRC-32-verified Opus and FLAC pages sought by bisection over granule positions).
