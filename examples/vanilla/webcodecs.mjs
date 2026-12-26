// Reads the tone fixtures by HTTP range request through createWebCodecsReader
// and reports what verify-webcodecs.mjs asserts: each stream against the tone
// it encodes, chunks against one continuous read, the bytes each read fetched,
// a media cache filled through the reader, and an aborted read.
import { createMediaCache, createWebCodecsReader } from "@lumen-timeline/media";
import { packetAt, parseMovie, readMovie } from "@lumen-timeline/media/internal";
import { tone } from "./media/tone.mjs";

const files = {
  flac: "tone-flac.mp4",
  opus: "tone-opus.mp4",
  aac: "tone-aac.mp4",
  "fmp4-opus": "tone-fmp4-opus.mp4",
  "fmp4-aac": "tone-fmp4-aac.mp4",
  "webm-opus": "tone-opus.webm",
  "ogg-opus": "tone-opus.ogg",
  "ogg-flac": "tone-flac.ogg",
};
const url = (name) => "/examples/vanilla/media/" + (files[name] ?? `tone-${name}.mp4`);

/** A file read by range request, logging each range it fetched. */
async function httpSource(name, log) {
  const head = await fetch(url(name), { method: "HEAD" });
  const size = Number(head.headers.get("content-length"));
  return {
    size,
    async read(start, end, signal) {
      log.push({ start, end });
      const response = await fetch(url(name), {
        headers: { Range: `bytes=${start}-${end - 1}` },
        signal,
      });
      if (response.status !== 206) throw new Error(`${name}: status ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
const bytes = (log) => log.reduce((sum, range) => sum + range.end - range.start, 0);

/** Root-mean-square difference from the tone, with the decoded audio moved by `lag` frames. */
function rmsAtLag(data, channel, rate, lag) {
  let sum = 0;
  let count = 0;
  for (let i = 4; i < data.length - 4; i++) {
    const error = data[i] - tone(channel, i + lag, rate);
    sum += error * error;
    count++;
  }
  return Math.sqrt(sum / count);
}

async function check(name) {
  const log = [];
  const reader = createWebCodecsReader({ open: () => httpSource(name, log) });
  const stream = { assetId: name, streamId: "main", assetVersion: 1 };
  const result = { name };
  const signal = new AbortController().signal;
  let info;
  let whole;
  try {
    info = await reader.describe(stream);
    result.index = { reads: log.length, bytes: bytes(log) };
    log.length = 0;
    const began = performance.now();
    whole = await reader.read(
      { ...stream, sampleRate: info.sampleRate, start: 0, end: info.frames },
      signal,
    );
    result.wholeMs = performance.now() - began;
  } catch (error) {
    return { name, unsupported: String(error) };
  }
  result.info = info;
  result.length = whole.length;
  result.channels = [];
  for (let c = 0; c < whole.numberOfChannels; c++) {
    const data = whole.getChannelData(c);
    let mismatches = 0;
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const error = Math.abs(data[i] - tone(c, i, info.sampleRate));
      if (error !== 0) mismatches++;
      peak = Math.max(peak, error);
    }
    const lags = {};
    for (const lag of [-2, -1, 0, 1, 2]) lags[lag] = rmsAtLag(data, c, info.sampleRate, lag);
    result.channels.push({ mismatches, peak, lags });
  }

  // Chunks on a one-second grid, as a cache reads them, and at odd edges.
  const ranges = [];
  for (let start = 0; start < info.frames; start += info.sampleRate)
    ranges.push([start, Math.min(start + info.sampleRate, info.frames)]);
  for (let start = 12345; start < info.frames; start += 7777)
    ranges.push([start, Math.min(start + 7777, info.frames)]);
  let maxDifference = 0;
  let differing = 0;
  const chunkBytes = [];
  const chunkMs = [];
  for (const [start, end] of ranges) {
    log.length = 0;
    const began = performance.now();
    const part = await reader.read({ ...stream, sampleRate: info.sampleRate, start, end }, signal);
    chunkMs.push(performance.now() - began);
    if (start % info.sampleRate === 0 && end - start === info.sampleRate)
      chunkBytes.push(bytes(log));
    if (part.length !== end - start)
      throw new Error(`${name}: chunk ${start} has ${part.length} frames`);
    for (let c = 0; c < part.numberOfChannels; c++) {
      const data = part.getChannelData(c);
      const reference = whole.getChannelData(c);
      for (let i = 0; i < data.length; i++) {
        const difference = Math.abs(data[i] - reference[start + i]);
        if (difference !== 0) differing++;
        maxDifference = Math.max(maxDifference, difference);
      }
    }
  }
  result.chunks = {
    count: ranges.length,
    maxDifference,
    differing,
    secondBytes: median(chunkBytes),
    medianMs: median(chunkMs),
    fileBytes: (await fetch(url(name), { method: "HEAD" })).headers.get("content-length") * 1,
  };

  // The whole stream through a media cache with one-second chunks.
  const media = createMediaCache({ reader, chunkSeconds: 1 });
  const hold = media.preload([
    { ...stream, sampleRate: info.sampleRate, start: 0, end: info.frames },
  ]);
  result.cache = {
    failed: await hold.settled,
    loaded: media.loaded(name, "main", 1),
    loads: media.diagnostics().loads,
  };
  hold.release();
  media.dispose();

  // A read aborted once it is under way.
  const controller = new AbortController();
  const reading = reader.read(
    { ...stream, sampleRate: info.sampleRate, start: 0, end: info.frames },
    controller.signal,
  );
  queueMicrotask(() => controller.abort());
  try {
    await reading;
    result.abort = "resolved";
  } catch (error) {
    result.abort = error?.name ?? String(error);
  }
  return result;
}

/**
 * With no gap merged, a chunk of the AAC file, whose audio is interleaved
 * with video, reads exactly its packets and those of its pre-roll.
 */
async function exactBytes(name, start, end) {
  const log = [];
  const source = await httpSource(name, log);
  const track = parseMovie(await readMovie(source));
  const reader = createWebCodecsReader({ open: () => source, gapBytes: 0 });
  const stream = { assetId: name, streamId: "main", assetVersion: 1 };
  await reader.describe(stream);
  log.length = 0;
  await reader.read(
    { ...stream, sampleRate: track.sampleRate, start, end },
    new AbortController().signal,
  );
  const shift = track.mediaStart - track.emptyFrames;
  const first = packetAt(track, start + shift);
  const last = packetAt(track, end + shift - 1);
  let expected = 0;
  for (let i = Math.max(0, first - track.preroll); i <= last; i++) expected += track.sizes[i];
  const read = log.slice().sort((a, b) => a.start - b.start);
  let overlaps = 0;
  for (let i = 1; i < read.length; i++) if (read[i].start < read[i - 1].end) overlaps++;
  return { trackId: track.trackId, expected, read: bytes(log), ranges: log.length, overlaps };
}

/** Reads a file's bytes whole through the reader. */
async function readBytes(data) {
  const reader = createWebCodecsReader({
    open: () => ({ size: data.length, read: async (start, end) => data.slice(start, end) }),
  });
  const stream = { assetId: "bytes", streamId: "main", assetVersion: 1 };
  const { sampleRate, frames } = await reader.describe(stream);
  const signal = new AbortController().signal;
  return reader.read({ ...stream, sampleRate, start: 0, end: frames }, signal);
}

/**
 * The fragmented Opus file without its second fragment. Decoders count their
 * timestamps on across the gap, so audio after it must not move into it.
 */
async function gap() {
  const file = new Uint8Array(await (await fetch(url("fmp4-opus"))).arrayBuffer());
  const view = new DataView(file.buffer);
  const kept = [];
  let fragment = 0;
  for (let at = 0; at < file.length;) {
    const size = view.getUint32(at);
    const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    if (type === "moof") fragment++;
    const dropped = type === "sidx" || ((type === "moof" || type === "mdat") && fragment === 2);
    if (!dropped) kept.push(file.subarray(at, at + size));
    at += size;
  }
  const buffer = await readBytes(new Uint8Array(await new Blob(kept).arrayBuffer()));
  const data = buffer.getChannelData(0);
  // The longest silence, then the audio after it once the decoder has settled.
  let run = 0;
  let silent = { start: 0, length: 0 };
  for (let i = 0; i < data.length; i++) {
    run = data[i] === 0 ? run + 1 : 0;
    if (run > silent.length) silent = { start: i - run + 1, length: run };
  }
  const from = silent.start + silent.length + 0.4 * buffer.sampleRate;
  const error = (start, end) => {
    let sum = 0;
    for (let i = start; i < end; i++) sum += (data[i] - tone(0, i, buffer.sampleRate)) ** 2;
    return Math.sqrt(sum / (end - start));
  };
  return {
    fragments: fragment,
    length: data.length,
    silent,
    before: error(4, silent.start - 4),
    after: error(Math.ceil(from), data.length - 4),
  };
}

/** The WebM file as a recorder writes it, with clusters of unknown size, against the original. */
async function recorded() {
  const file = new Uint8Array(await (await fetch(url("webm-opus"))).arrayBuffer());
  const whole = await readBytes(file);
  const unsized = file.slice();
  let clusters = 0;
  for (let i = 0; i + 12 < file.length; i++) {
    if (file[i] !== 0x1f || file[i + 1] !== 0x43 || file[i + 2] !== 0xb6 || file[i + 3] !== 0x75)
      continue;
    // The same number of bytes, every value bit set: an unknown size.
    const width = Math.clz32(file[i + 4]) - 23;
    unsized.fill(0xff, i + 4, i + 4 + width);
    unsized[i + 4] = (1 << (9 - width)) - 1;
    clusters++;
  }
  const buffer = await readBytes(unsized);
  let differing = Math.abs(buffer.length - whole.length);
  for (let c = 0; c < whole.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    whole.getChannelData(c).forEach((value, i) => {
      if (data[i] !== value) differing++;
    });
  }
  return { clusters, length: buffer.length, differing };
}

window.lumenWebCodecs = { check, exactBytes, gap, recorded, ready: true };
