import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ContainerError,
  createMediaCache,
  createWebCodecsReader,
  Mp4Error,
} from "@lumen-timeline/media";
import type {
  AudioDataLike,
  ByteRangeSource,
  ChannelBufferLike,
  WebCodecsClasses,
} from "@lumen-timeline/media";
import { byteRanges, packetAt, parseMovie, readMovie } from "@lumen-timeline/media/internal";
import type { Mp4AudioTrack } from "@lumen-timeline/media/internal";

const fixtureFile = (filename: string): Uint8Array =>
  new Uint8Array(
    readFileSync(new URL(`../../../examples/vanilla/media/${filename}`, import.meta.url)),
  );
const fixture = (name: string): Uint8Array => fixtureFile(`tone-${name}.mp4`);

/** A file in memory, logging each range read. */
function memory(bytes: Uint8Array, known = true) {
  const reads: { start: number; end: number }[] = [];
  const source: ByteRangeSource = {
    ...(known ? { size: bytes.byteLength } : {}),
    read: async (start, end, signal) => {
      signal?.throwIfAborted();
      reads.push({ start, end });
      return bytes.slice(start, Math.min(end, bytes.byteLength));
    },
  };
  return { source, reads };
}

async function track(name: string): Promise<Mp4AudioTrack> {
  return parseMovie(await readMovie(memory(fixture(name)).source));
}

test("the fixtures' indexes give each codec's configuration, timing and packets", async () => {
  const flac = await track("flac");
  const opus = await track("opus");
  const aac = await track("aac");
  for (const [t, want] of [
    [
      flac,
      { trackId: 1, codec: "flac", sampleRate: 48000, frames: 216000, mediaStart: 0, preroll: 0 },
    ],
    [
      opus,
      {
        trackId: 1,
        codec: "opus",
        sampleRate: 48000,
        frames: 216000,
        mediaStart: 312,
        preroll: 20,
      },
    ],
    [
      aac,
      {
        trackId: 2,
        codec: "mp4a.40.2",
        sampleRate: 44100,
        frames: 198450,
        mediaStart: 1024,
        preroll: 2,
      },
    ],
  ] as const) {
    const { trackId, codec, sampleRate, frames, mediaStart, preroll } = t;
    assert.deepEqual({ trackId, codec, sampleRate, frames, mediaStart, preroll }, want);
    assert.equal(t.numberOfChannels, 2);
    assert.equal(t.emptyFrames, 0);
    // The packets cover the presented frames after the priming, in order.
    const last = t.times.length - 1;
    assert.ok(t.times[last] + t.durations[last] >= mediaStart + frames);
    for (let i = 1; i < t.times.length; i++)
      assert.equal(t.times[i], t.times[i - 1] + t.durations[i - 1]);
  }
  // FLAC's description is the stream marker and its metadata, STREAMINFO first and last.
  assert.deepEqual(
    [...(flac.description ?? new Uint8Array()).subarray(0, 5)],
    [0x66, 0x4c, 0x61, 0x43, 0x80],
  );
  // Opus gets an identification header whose pre-skip is left to the edit list.
  const head = opus.description ?? new Uint8Array();
  assert.equal(new TextDecoder().decode(head.subarray(0, 8)), "OpusHead");
  assert.equal(head[9], 2);
  assert.equal(new DataView(head.buffer).getUint16(10, true), 0);
  assert.equal(new DataView(head.buffer).getUint32(12, true), 48000);
  // AAC-LC's AudioSpecificConfig: object type 2, 44.1 kHz, stereo, then FFmpeg's
  // explicit signal that there is no SBR.
  assert.deepEqual([...(aac.description ?? [])], [0x12, 0x10, 0x56, 0xe5, 0x00]);
  // Every AAC packet lies in the file, between the video's.
  const size = fixture("aac").byteLength;
  for (let i = 0; i < aac.offsets.length; i++) assert.ok(aac.offsets[i] + aac.sizes[i] <= size);
});

test("finding the index reads a few headers when it follows the media", async () => {
  const opus = fixture("opus");
  for (const known of [true, false]) {
    const { source, reads } = memory(opus, known);
    const moov = await readMovie(source);
    assert.equal(String.fromCharCode(...moov.subarray(4, 8)), "mvhd");
    // 64 KiB, the header after the media, then the index itself.
    assert.equal(reads.length, 3);
  }
  const { source, reads } = memory(fixture("flac"));
  await readMovie(source);
  assert.equal(reads.length, 1);
  await assert.rejects(readMovie(memory(opus.subarray(0, 70000)).source), Mp4Error);
  await assert.rejects(readMovie(memory(opus.subarray(0, 40)).source), /No moov box/);
});

// Builders for index boxes the fixtures do not cover.
const u16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n: number): number[] => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const text = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
function box(type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array {
  const body = parts.flatMap((part) => [...part]);
  return new Uint8Array([...u32(8 + body.length), ...text(type), ...body]);
}
const full = (type: string, version: number, ...parts: (number[] | Uint8Array)[]): Uint8Array =>
  box(type, [version, 0, 0, 0], ...parts);

interface Synthetic {
  readonly packets?: number;
  readonly frames?: number;
  readonly elst?: Uint8Array | null;
  readonly wide?: boolean;
  readonly handler?: string;
  readonly mvex?: boolean;
  /** The sample entry, in place of FLAC's. */
  readonly entry?: Uint8Array;
}

const flacEntry = (): Uint8Array =>
  box(
    "fLaC",
    [0, 0, 0, 0, 0, 0, ...u16(1)],
    [...u32(0), ...u32(0), ...u16(2), ...u16(16), ...u32(0), ...u32((48000 << 16) >>> 0)],
    full(
      "dfLa",
      0,
      [0x80, 0, 0, 34],
      Array.from({ length: 34 }, () => 0),
    ),
  );

/** A FLAC track of `packets` packets of `frames` frames, two to a chunk at 1,000-byte steps. */
function movie({
  packets = 8,
  frames = 4096,
  elst = null,
  wide = false,
  handler = "soun",
  mvex = false,
  entry = flacEntry(),
}: Synthetic) {
  const chunks = Math.ceil(packets / 2);
  const stbl = box(
    "stbl",
    full("stsd", 0, u32(1), entry),
    full("stts", 0, u32(1), u32(packets), u32(frames)),
    full("stsc", 0, u32(1), u32(1), u32(2), u32(1)),
    wide
      ? full(
          "stz2",
          0,
          [0, 0, 0, 16],
          u32(packets),
          ...Array.from({ length: packets }, (_, i) => u16(100 + i)),
        )
      : full(
          "stsz",
          0,
          u32(0),
          u32(packets),
          ...Array.from({ length: packets }, (_, i) => u32(100 + i)),
        ),
    wide
      ? full(
          "co64",
          0,
          u32(chunks),
          ...Array.from({ length: chunks }, (_, i) => u64(2 ** 33 + i * 1000)),
        )
      : full(
          "stco",
          0,
          u32(chunks),
          ...Array.from({ length: chunks }, (_, i) => u32(1000 + i * 1000)),
        ),
  );
  const mdhd = wide
    ? full("mdhd", 1, u64(0), u64(0), u32(48000), u64(packets * frames), u32(0))
    : full("mdhd", 0, u32(0), u32(0), u32(48000), u32(packets * frames), u32(0));
  const trak = box(
    "trak",
    full("tkhd", 0, u32(0), u32(0), u32(7), u32(0), u32(0)),
    ...(elst ? [box("edts", elst)] : []),
    box(
      "mdia",
      mdhd,
      full(
        "hdlr",
        0,
        u32(0),
        text(handler),
        Array.from({ length: 12 }, () => 0),
        [0],
      ),
      box("minf", stbl),
    ),
  );
  const moov = box(
    "moov",
    full(
      "mvhd",
      0,
      u32(0),
      u32(0),
      u32(1000),
      u32(0),
      Array.from({ length: 80 }, () => 0),
    ),
    trak,
    ...(mvex ? [box("mvex")] : []),
  );
  return moov.subarray(8);
}
const edit = (duration: number, time: number, rate = 0x10000): number[] => [
  ...u32(duration),
  ...u32(time),
  ...u32(rate),
];
const elst = (...entries: number[][]): Uint8Array =>
  full("elst", 0, u32(entries.length), ...entries);

test("edit lists, 64-bit offsets and compact sizes are read", () => {
  // 250 ms of silence in the movie's milliseconds, then the media from frame 100 for 0.5 s.
  const t = parseMovie(movie({ elst: elst(edit(250, -1), edit(500, 100)), wide: true }));
  assert.equal(t.trackId, 7);
  assert.equal(t.emptyFrames, 12000);
  assert.equal(t.mediaStart, 100);
  assert.equal(t.frames, 12000 + 24000);
  assert.equal(t.offsets[0], 2 ** 33);
  assert.equal(t.offsets[1], 2 ** 33 + 100);
  assert.equal(t.offsets[2], 2 ** 33 + 1000);
  assert.equal(t.sizes[3], 103);
  // Without an edit list the media plays from its start to its end.
  const plain = parseMovie(movie({}));
  assert.equal(plain.frames, 8 * 4096);
  assert.equal(plain.mediaStart, 0);
  // Two contiguous media edits are one.
  assert.equal(parseMovie(movie({ elst: elst(edit(100, 0), edit(100, 4800)) })).frames, 9600);
  assert.throws(
    () => parseMovie(movie({ elst: elst(edit(100, 0), edit(100, 9000)) })),
    /more than one/,
  );
  assert.throws(() => parseMovie(movie({ elst: elst(edit(100, 0, 0x20000)) })), /rate/);
  assert.throws(
    () => parseMovie(movie({ elst: elst(edit(100, 0), edit(100, -1)) })),
    /empty edit after/,
  );
  assert.throws(() => parseMovie(movie({ mvex: true })), /Fragmented/);
  assert.throws(() => parseMovie(movie({ handler: "vide" })), /No audio track/);
  assert.throws(() => parseMovie(movie({ handler: "vide" }), 7), /not audio/);
  assert.throws(() => parseMovie(movie({}), 3), /No track 3/);
  assert.throws(() => parseMovie(movie({}).subarray(0, 200)), Mp4Error);
});

test("packets are found by media time and their bytes read in merged ranges", () => {
  const t = parseMovie(movie({ packets: 8 }));
  assert.equal(packetAt(t, 0), 0);
  assert.equal(packetAt(t, 4095), 0);
  assert.equal(packetAt(t, 4096), 1);
  assert.equal(packetAt(t, 8 * 4096), 8);
  // Packets 0 and 1 share a chunk; chunk 2 starts 799 bytes after packet 1 ends.
  assert.deepEqual(byteRanges(t, 0, 3, 0), [
    { start: 1000, end: 1201 },
    { start: 2000, end: 2205 },
  ]);
  assert.deepEqual(byteRanges(t, 0, 3, 799), [{ start: 1000, end: 2205 }]);
});

/**
 * A decoder whose output sample is its media time over 4096, exactly, so the
 * test can see where each block landed. `trim` drops the first frames of the
 * first output and moves its timestamp, as a decoder that hides priming does.
 */
class Chunk {
  readonly timestamp: number;
  readonly duration: number;
  constructor(init: { timestamp: number; duration: number }) {
    this.timestamp = init.timestamp;
    this.duration = init.duration;
  }
}

function fakeCodecs(
  options: { trim?: number; dropLast?: boolean; rate?: number; frames?: number } = {},
) {
  const log = { configured: 0, decoded: 0, closed: 0, decoders: 0 };
  class Data implements AudioDataLike {
    readonly numberOfChannels = 2;
    readonly timestamp: number;
    readonly numberOfFrames: number;
    readonly sampleRate: number;
    readonly first: number;
    constructor(timestamp: number, numberOfFrames: number, sampleRate: number, first: number) {
      this.timestamp = timestamp;
      this.numberOfFrames = numberOfFrames;
      this.sampleRate = sampleRate;
      this.first = first;
    }
    copyTo(
      destination: Float32Array,
      o: { planeIndex: number; frameOffset: number; frameCount: number },
    ) {
      assert.ok(
        destination.length >= o.frameCount && o.frameOffset + o.frameCount <= this.numberOfFrames,
      );
      for (let i = 0; i < o.frameCount; i++)
        destination[i] =
          (((this.first + o.frameOffset + i) % 4096) / 4096) * (o.planeIndex ? -1 : 1);
    }
    close() {}
  }
  const classes: WebCodecsClasses = {
    AudioDecoder: class {
      state = "unconfigured";
      private queue: { timestamp: number; duration: number }[] = [];
      private rate = 48000;
      private readonly init: { output: (data: AudioDataLike) => void; error: (e: unknown) => void };
      constructor(init: { output: (data: AudioDataLike) => void; error: (e: unknown) => void }) {
        this.init = init;
        log.decoders++;
      }
      configure(config: { sampleRate: number }) {
        log.configured++;
        this.rate = config.sampleRate;
        this.state = "configured";
      }
      decode(chunk: unknown) {
        log.decoded++;
        assert.ok(chunk instanceof Chunk);
        this.queue.push(chunk);
      }
      async flush() {
        const queue = this.queue;
        this.queue = [];
        // Browsers' decoders stamp output by counting on from the first packet, across any gap.
        let at = Math.round(((queue[0]?.timestamp ?? 0) * this.rate) / 1e6);
        queue.forEach((chunk, i) => {
          if (options.dropLast && i === queue.length - 1) return;
          let frames = options.frames ?? Math.round((chunk.duration * this.rate) / 1e6);
          let first = at;
          at += frames;
          if (i === 0 && options.trim) {
            first += options.trim;
            frames -= options.trim;
          }
          const rate = options.rate ?? this.rate;
          this.init.output(new Data(Math.round((first * 1e6) / this.rate), frames, rate, first));
        });
      }
      close() {
        log.closed++;
        this.state = "closed";
      }
    },
    EncodedAudioChunk: Chunk,
  };
  return { classes, log };
}

function planar(numberOfChannels: number, length: number, sampleRate: number): ChannelBufferLike {
  const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  return { numberOfChannels, length, sampleRate, getChannelData: (c) => channels[c] };
}

const stream = { assetId: "a", streamId: "main", assetVersion: 1 };
const never = new AbortController().signal;
const expectRamp = (buffer: ChannelBufferLike, start: number, mediaOffset: number, silent = 0) => {
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  for (let i = 0; i < buffer.length; i++) {
    const frame = start + i;
    const value = frame < silent ? 0 : ((frame - silent + mediaOffset) % 4096) / 4096;
    if (left[i] !== value || right[i] !== -value)
      assert.fail(`frame ${frame}: ${left[i]} and ${right[i]}, not ${value}`);
  }
};

test("a read decodes its packets and pre-roll and places each block by its timestamp", async () => {
  for (const trim of [0, 312]) {
    const { classes, log } = fakeCodecs({ trim });
    const file = fixture("opus");
    const reader = createWebCodecsReader({
      open: () => memory(file).source,
      webCodecs: classes,
      createBuffer: planar,
    });
    const info = await reader.describe(stream);
    assert.deepEqual(
      { ...info },
      { trackId: 1, codec: "opus", sampleRate: 48000, numberOfChannels: 2, frames: 216000 },
    );
    const t = await track("opus");
    const buffer = await reader.read(
      { ...stream, sampleRate: 48000, start: 100000, end: 130000 },
      never,
    );
    expectRamp(buffer, 100000, 312);
    const first = packetAt(t, 100312);
    const last = packetAt(t, 130311);
    assert.equal(log.decoded, last - first + 1 + 20);
    assert.equal(log.closed, 1);
    // A read from the start: the decoder's trimming of its first block lies in the priming.
    const start = await reader.read({ ...stream, sampleRate: 48000, start: 0, end: 4000 }, never);
    expectRamp(start, 0, 312);
  }
});

test("leading empty edits read as silence", async () => {
  const { classes } = fakeCodecs();
  const moov = box("moov", movie({ elst: elst(edit(250, -1), edit(500, 100)) }));
  const file = new Uint8Array(4000 + moov.byteLength);
  file.set(moov, 0);
  const reader = createWebCodecsReader({
    open: () => memory(file).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  const buffer = await reader.read(
    { ...stream, sampleRate: 48000, start: 11000, end: 13000 },
    never,
  );
  expectRamp(buffer, 11000, 100, 12000);
  const silent = await reader.read({ ...stream, sampleRate: 48000, start: 0, end: 1000 }, never);
  assert.ok(silent.getChannelData(0).every((x) => x === 0));
});

test("a decoder that leaves frames out, or decodes at another rate, fails the read", async () => {
  const file = fixture("flac");
  const dropping = fakeCodecs({ dropLast: true });
  const reader = createWebCodecsReader({
    open: () => memory(file).source,
    webCodecs: dropping.classes,
    createBuffer: planar,
  });
  await assert.rejects(
    reader.read({ ...stream, sampleRate: 48000, start: 0, end: 48000 }, never),
    /decoded frames up to/,
  );
  const doubled = fakeCodecs({ rate: 96000 });
  const other = createWebCodecsReader({
    open: () => memory(file).source,
    webCodecs: doubled.classes,
    createBuffer: planar,
  });
  await assert.rejects(
    other.read({ ...stream, sampleRate: 48000, start: 0, end: 48000 }, never),
    /96000 Hz/,
  );
  await assert.rejects(
    other.read({ ...stream, sampleRate: 44100, start: 0, end: 4410 }, never),
    RangeError,
  );
  await assert.rejects(
    other.read({ ...stream, sampleRate: 48000, start: 216000, end: 220000 }, never),
    RangeError,
  );
});

test("the index is read once per asset version, and a failure is not kept", async () => {
  const { classes } = fakeCodecs();
  let opens = 0;
  let fail = true;
  const file = fixture("flac");
  const reader = createWebCodecsReader({
    open: () => {
      opens++;
      if (fail) throw new Error("offline");
      return memory(file).source;
    },
    webCodecs: classes,
    createBuffer: planar,
  });
  await assert.rejects(reader.describe(stream), /offline/);
  fail = false;
  await Promise.all(
    [0, 1, 2].map((i) =>
      reader.read({ ...stream, sampleRate: 48000, start: i * 1000, end: i * 1000 + 500 }, never),
    ),
  );
  assert.equal(opens, 2);
  await reader.describe({ ...stream, assetVersion: 2 });
  assert.equal(opens, 3);
  reader.forget(stream);
  await reader.describe(stream);
  assert.equal(opens, 4);
});

test("an aborted read stops fetching and closes its decoder", async () => {
  const { classes, log } = fakeCodecs();
  const file = fixture("flac");
  const controller = new AbortController();
  const { source } = memory(file);
  let indexed = false;
  const reader = createWebCodecsReader({
    open: () => ({
      size: source.size,
      read: async (start, end, signal) => {
        // The index reads freely; the first media read sees the abort.
        if (indexed) controller.abort();
        return source.read(start, end, signal);
      },
    }),
    webCodecs: classes,
    createBuffer: planar,
  });
  await reader.describe(stream);
  indexed = true;
  await assert.rejects(
    reader.read({ ...stream, sampleRate: 48000, start: 0, end: 48000 }, controller.signal),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(log.decoders, 0);
});

test("a media cache reads a stream in chunks through the reader", async () => {
  const { classes } = fakeCodecs();
  const file = fixture("aac");
  const reader = createWebCodecsReader({
    open: () => memory(file).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  const media = createMediaCache({ reader, chunkSeconds: 1 });
  try {
    const hold = media.preload([{ ...stream, sampleRate: 44100, start: 0, end: 198450 }]);
    assert.equal(await hold.settled, 0);
    assert.deepEqual(media.loaded("a", "main", 1), [{ start: 0, end: 198450 }]);
    hold.release();
  } finally {
    media.dispose();
  }
});

test("options are checked", () => {
  // @ts-expect-error: a JavaScript caller without the option.
  assert.throws(() => createWebCodecsReader({}), TypeError);
  assert.throws(
    () => createWebCodecsReader({ open: () => memory(new Uint8Array()).source, gapBytes: -1 }),
    RangeError,
  );
});

test("fragmented MP4, WebM and Ogg fixtures describe and decode across boundaries", async () => {
  const cases = [
    {
      file: "tone-fmp4-opus.mp4",
      codec: "opus",
      sampleRate: 48000,
      frames: 216000,
      mediaStart: 312,
    },
    {
      file: "tone-fmp4-aac.mp4",
      codec: "mp4a.40.2",
      sampleRate: 48000,
      frames: 216000,
      mediaStart: 1024,
    },
    { file: "tone-opus.webm", codec: "opus", sampleRate: 48000, frames: 216000, mediaStart: 312 },
    { file: "tone-opus.ogg", codec: "opus", sampleRate: 48000, frames: 216000, mediaStart: 312 },
    { file: "tone-flac.ogg", codec: "flac", sampleRate: 48000, frames: 216000, mediaStart: 0 },
  ] as const;

  for (const item of cases) {
    const bytes = fixtureFile(item.file);
    for (const knownSize of [true, false]) {
      const { classes } = fakeCodecs();
      const { source, reads } = memory(bytes, knownSize);
      const reader = createWebCodecsReader({
        open: () => source,
        webCodecs: classes,
        createBuffer: planar,
      });
      const info = await reader.describe(stream);
      assert.deepEqual(
        { ...info },
        {
          trackId: 1,
          codec: item.codec,
          sampleRate: item.sampleRate,
          numberOfChannels: 2,
          frames: item.frames,
        },
        `${item.file} (knownSize=${knownSize})`,
      );
      // Read start, middle across fragment/cluster/page boundaries, and the very end.
      for (const [from, to] of [
        [0, 12000],
        [45000, 99000],
        [190000, item.frames],
      ] as const) {
        const buf = await reader.read(
          { ...stream, sampleRate: item.sampleRate, start: from, end: to },
          new AbortController().signal,
        );
        assert.equal(buf.length, to - from, `${item.file} [${from}..${to})`);
        assert.equal(buf.numberOfChannels, 2);
        const left = buf.getChannelData(0);
        // The fake decoder encodes sample value = (mediaSample % 4096) / 4096.
        const firstMedia = from + item.mediaStart;
        const lastMedia = to - 1 + item.mediaStart;
        assert.equal(left[0], (firstMedia % 4096) / 4096, `${item.file} first sample at ${from}`);
        assert.equal(
          left[left.length - 1],
          (lastMedia % 4096) / 4096,
          `${item.file} last sample at ${to}`,
        );
      }
      assert.ok(reads.length > 0);
    }
  }
});

test("fragmented MP4 falls back to walking moof boxes when sidx is absent", async () => {
  const bytes = fixtureFile("tone-fmp4-opus.mp4");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Strip top-level sidx boxes so the reader must index by walking moof headers.
  const kept: Uint8Array[] = [];
  for (let at = 0; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type !== "sidx") kept.push(bytes.subarray(at, at + size));
    at += size;
  }
  const total = kept.reduce((s, part) => s + part.byteLength, 0);
  const stripped = new Uint8Array(total);
  let pos = 0;
  for (const part of kept) {
    stripped.set(part, pos);
    pos += part.byteLength;
  }
  const { classes } = fakeCodecs();
  const reader = createWebCodecsReader({
    open: () => memory(stripped).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  const info = await reader.describe(stream);
  assert.equal(info.codec, "opus");
  assert.equal(info.frames, 216000);
  const buf = await reader.read(
    { ...stream, sampleRate: 48000, start: 96000, end: 144000 },
    new AbortController().signal,
  );
  assert.equal(buf.length, 48000);
  assert.equal(buf.getChannelData(0)[0], ((96000 + 312) % 4096) / 4096);
});

test("WebM without Cues indexes by walking Cluster headers", async () => {
  // Truncate the trailing Cues element and zero out SeekHead's Cues entry so the
  // reader must fall back to walking Cluster headers.
  const bytes = new Uint8Array(fixtureFile("tone-opus.webm"));
  // Locate the Cues element ID (0x1c 0x53 0xbb 0x6b) in SeekHead and at the tail.
  let cuesAt = -1;
  for (let i = bytes.byteLength - 4; i >= 0; i--) {
    if (
      bytes[i] === 0x1c &&
      bytes[i + 1] === 0x53 &&
      bytes[i + 2] === 0xbb &&
      bytes[i + 3] === 0x6b
    ) {
      cuesAt = i;
      break;
    }
  }
  assert.ok(cuesAt > 1000, "fixture has trailing Cues");
  const withoutCues = bytes.slice(0, cuesAt);
  // Change the SeekID 0x1c53bb6b in SeekHead to a dummy ID so SeekHead ignores Cues.
  for (let i = 0; i < 200; i++) {
    if (
      withoutCues[i] === 0x1c &&
      withoutCues[i + 1] === 0x53 &&
      withoutCues[i + 2] === 0xbb &&
      withoutCues[i + 3] === 0x6b
    ) {
      withoutCues[i] = 0x1f;
    }
  }
  // Adjust Segment size (at byte 40..48 in FFmpeg's WebM, or mark as unknown size 0x01ffffffffffffff).
  // Locate Segment ID 0x18538067 and replace its 8-byte VINT size with unknown size.
  for (let i = 0; i < 64; i++) {
    if (
      withoutCues[i] === 0x18 &&
      withoutCues[i + 1] === 0x53 &&
      withoutCues[i + 2] === 0x80 &&
      withoutCues[i + 3] === 0x67
    ) {
      withoutCues.set([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], i + 4);
      break;
    }
  }
  const { classes } = fakeCodecs();
  const reader = createWebCodecsReader({
    open: () => memory(withoutCues).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  const info = await reader.describe(stream);
  assert.equal(info.codec, "opus");
  assert.equal(info.frames, 216000);
  const buf = await reader.read(
    { ...stream, sampleRate: 48000, start: 48000, end: 96000 },
    new AbortController().signal,
  );
  assert.equal(buf.length, 48000);
  assert.equal(buf.getChannelData(0)[0], ((48000 + 312) % 4096) / 4096);
});

test("malformed WebM and Ogg fail with ContainerError, and Mp4Error extends ContainerError", async () => {
  assert.ok(new Mp4Error("bad") instanceof ContainerError);
  const { classes } = fakeCodecs();
  const badWebm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00]);
  const badOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00]);
  for (const data of [badWebm, badOgg]) {
    const reader = createWebCodecsReader({
      open: () => memory(data).source,
      webCodecs: classes,
      createBuffer: planar,
    });
    await assert.rejects(reader.describe(stream), ContainerError);
  }
});

test("a media cache preloads fragmented MP4, WebM and Ogg streams", async () => {
  for (const file of ["tone-fmp4-opus.mp4", "tone-opus.webm", "tone-opus.ogg", "tone-flac.ogg"]) {
    const { classes } = fakeCodecs();
    const reader = createWebCodecsReader({
      open: () => memory(fixtureFile(file)).source,
      webCodecs: classes,
      createBuffer: planar,
    });
    const media = createMediaCache({ reader, chunkSeconds: 1 });
    try {
      const hold = media.preload([{ ...stream, sampleRate: 48000, start: 0, end: 216000 }]);
      assert.equal(await hold.settled, 0, file);
      assert.deepEqual(media.loaded("a", "main", 1), [{ start: 0, end: 216000 }], file);
      hold.release();
    } finally {
      media.dispose();
    }
  }
});

test("a gap between MP4 packets reads as silence, and a packet lasts only what it decodes to", async () => {
  // Packet 1 is stamped to last 8,192 frames but decodes to 4,096, as FFmpeg stretches a
  // packet over a gap.
  const moov = movie({ packets: 4 });
  const at = moov.findIndex((_, i) => String.fromCharCode(...moov.subarray(i, i + 4)) === "stts");
  const runs = full("stts", 0, u32(3), ...[1, 4096, 1, 8192, 2, 4096].map(u32));
  assert.equal(runs.byteLength, 40);
  // The longer table goes in a rebuilt file: grow each box around it by the difference.
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const grown = runs.byteLength - view.getUint32(at - 4);
  for (const name of ["trak", "mdia", "minf", "stbl"]) {
    const outer = moov.findIndex(
      (_, i) => String.fromCharCode(...moov.subarray(i, i + 4)) === name,
    );
    view.setUint32(outer - 4, view.getUint32(outer - 4) + grown);
  }
  const old = runs.byteLength - grown;
  const file = new Uint8Array(4000);
  file.set(box("moov", moov.subarray(0, at - 4), runs, moov.subarray(at - 4 + old)));
  // Bytes 1000 to 1201 and 2000 to 2205 hold the packets: FLAC frames of 4,096 samples.
  assert.ok(file.findLastIndex((byte) => byte !== 0) < 1000);
  for (const offset of [1000, 1100, 2000, 2102]) file.set([0xff, 0xf8, 0xc9, 0x18, 0, 0], offset);
  const { classes } = fakeCodecs({ frames: 4096 });
  const reader = createWebCodecsReader({
    open: () => memory(file).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  assert.equal((await reader.describe(stream)).frames, 20480);
  const buffer = await reader.read({ ...stream, sampleRate: 48000, start: 0, end: 20480 }, never);
  const left = buffer.getChannelData(0);
  for (let i = 0; i < 20480; i++)
    if (left[i] !== (i >= 8192 && i < 12288 ? 0 : (i % 4096) / 4096)) assert.fail(`frame ${i}`);
});

/** A fragmented FLAC file: `sidx` boxes, then a `moof` and its media for each fragment. */
function fragmented(
  fragments: readonly { readonly track: number; readonly packets: number }[],
  indexed: readonly { readonly id: number; readonly durations: readonly number[] }[],
): Uint8Array {
  let time = 0;
  const parts = fragments.map(({ track: id, packets }) => {
    const size = 84 + packets * 8;
    const moof = box(
      "moof",
      full("mfhd", 0, u32(1)),
      box(
        "traf",
        box("tfhd", [0, 2, 0, 0], u32(id)),
        full("tfdt", 0, u32(time)),
        box(
          "trun",
          [0, 0, 3, 1],
          u32(packets),
          u32(size + 8),
          ...Array.from({ length: packets }, () => [...u32(4096), ...u32(6)]),
        ),
      ),
    );
    assert.equal(moof.byteLength, size);
    if (id === 7) time += packets * 4096;
    const frames = Array.from({ length: packets }, () => [0xff, 0xf8, 0xc9, 0x18, 0, 0]).flat();
    return new Uint8Array([...moof, ...box("mdat", frames)]);
  });
  const index = indexed.map(({ id, durations }, i) =>
    full(
      "sidx",
      0,
      u32(id),
      u32(48000),
      u32(0),
      // Each index is followed by those after it.
      u32(indexed.slice(i + 1).reduce((sum, next) => sum + 32 + next.durations.length * 12, 0)),
      u16(0),
      u16(durations.length),
      ...durations.flatMap((duration, k) => [
        u32(parts[k]?.byteLength ?? 0),
        u32(duration),
        u32(0),
      ]),
    ),
  );
  const moov = box("moov", movie({ packets: 0, mvex: true }));
  return new Uint8Array([moov, ...index, ...parts].flatMap((part) => [...part]));
}

test("fragments are found by their own track's index, or measured when only another track has one", async () => {
  const layout = [
    { track: 7, packets: 4 },
    { track: 7, packets: 4 },
    { track: 7, packets: 2 },
    { track: 1, packets: 1 },
  ];
  const own = { id: 7, durations: [16384, 16384, 8192, 0] };
  // The video runs on past the audio, or stops before it.
  for (const length of [30000, 9000]) {
    const video = { id: 1, durations: [length, length, length, length] };
    for (const indexed of [[video, own], [own, video], [video]]) {
      const { classes } = fakeCodecs();
      const reader = createWebCodecsReader({
        open: () => memory(fragmented(layout, indexed)).source,
        webCodecs: classes,
        createBuffer: planar,
      });
      assert.equal((await reader.describe(stream)).frames, 40960);
      for (const [start, end] of [
        [0, 40960],
        [20000, 30000],
        [36864, 40960],
      ] as const)
        expectRamp(
          await reader.read({ ...stream, sampleRate: 48000, start, end }, never),
          start,
          0,
        );
    }
  }
});

test("a sidx reference that spans several fragments reads them all", async () => {
  const layout = [
    { track: 7, packets: 4 },
    { track: 7, packets: 4 },
  ];
  const bytes = fragmented(layout, [{ id: 7, durations: [32768] }]);
  // The one reference covers both fragments.
  const at = bytes.findIndex((_, i) => String.fromCharCode(...bytes.subarray(i, i + 4)) === "sidx");
  const view = new DataView(bytes.buffer);
  view.setUint32(at + 28, bytes.byteLength - (at + 40));
  const { classes } = fakeCodecs();
  const reader = createWebCodecsReader({
    open: () => memory(bytes).source,
    webCodecs: classes,
    createBuffer: planar,
  });
  assert.equal((await reader.describe(stream)).frames, 32768);
  expectRamp(
    await reader.read({ ...stream, sampleRate: 48000, start: 0, end: 32768 }, never),
    0,
    0,
  );
});

test("QuickTime's AAC description is found inside its wave box", () => {
  const config = [0x11, 0x90];
  const esds = full(
    "esds",
    0,
    [0x03, 22, 0, 1, 0],
    [0x04, 17, 0x40, 0x15, ...Array.from({ length: 11 }, () => 0)],
    [0x05, 2, ...config],
  );
  // Version 1 adds four fields, and `wave` may end with four zero bytes.
  for (const end of [[], [0, 0, 0, 0], [0, 0, 0, 8, 0, 0, 0, 0]]) {
    const entry = box(
      "mp4a",
      [0, 0, 0, 0, 0, 0, ...u16(1)],
      [...u16(1), ...u16(0), ...u32(0), ...u16(2), ...u16(16), ...u32(0)],
      u32((48000 << 16) >>> 0),
      Array.from({ length: 16 }, () => 0),
      box("wave", box("frma", text("mp4a")), esds, end),
    );
    const t = parseMovie(movie({ entry }));
    assert.equal(t.codec, "mp4a.40.2");
    assert.deepEqual([...(t.description ?? [])], config);
  }
});

test("a packet count the file cannot hold is refused before memory is taken for it", async () => {
  const bytes = fragmented([{ track: 7, packets: 1 }], []);
  const at = bytes.findIndex((_, i) => String.fromCharCode(...bytes.subarray(i, i + 4)) === "trun");
  const view = new DataView(bytes.buffer);
  const moov = box("moov", movie({ packets: 4 }));
  const size = moov.findIndex((_, i) => String.fromCharCode(...moov.subarray(i, i + 4)) === "stsz");
  const table = new DataView(moov.buffer);
  table.setUint32(size + 8, 1);
  for (const count of [2 ** 32 - 1, 2 ** 23]) {
    // Per-packet records that run past the box, then none at all.
    view.setUint32(at + 8, count);
    for (const flags of [0x301, 0x001]) {
      view.setUint32(at + 4, flags);
      for (const known of [true, false])
        await assert.rejects(describe(memory(bytes, known).source), Mp4Error);
    }
    table.setUint32(size + 12, count);
    for (const known of [true, false])
      await assert.rejects(describe(memory(moov, known).source), /do not fit/);
  }
});

function describe(source: ByteRangeSource) {
  const { classes } = fakeCodecs();
  return createWebCodecsReader({ open: () => source, webCodecs: classes }).describe(stream);
}

// Builders for WebM files the fixtures do not cover.
const vint = (n: number): number[] => {
  const bytes = u64(n);
  bytes[0] = 1;
  return bytes;
};
const unknown = [1, 255, 255, 255, 255, 255, 255, 255];
const element = (id: number, ...parts: (number[] | Uint8Array)[]): Uint8Array => {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  return join(idBytes(id), vint(length), ...parts);
};
const idBytes = (id: number): number[] => u32(id).slice(u32(id).findIndex((byte) => byte > 0));
function join(...parts: (number[] | Uint8Array)[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

interface WebmLayout {
  /** The 20 ms packets each cluster holds, by their number in the stream. */
  readonly clusters: readonly (readonly number[])[];
  readonly unknownSizes?: boolean;
  /** Clusters named in the Cues, which come first. No Cues without them. */
  readonly cued?: readonly number[];
  /** Bytes of video at the start of each cluster. */
  readonly video?: number;
  /** Milliseconds to move packet timestamps by, as a recorder's clock does. */
  readonly stray?: (packet: number) => number;
}

/** A WebM of Opus packets with no pre-skip, each at its number times 20 ms. */
function webm({
  clusters,
  unknownSizes = false,
  cued,
  video = 0,
  stray = () => 0,
}: WebmLayout): Uint8Array {
  const opusHead = [...text("OpusHead"), 1, 2, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0];
  const tracks = element(
    0x1654ae6b,
    element(0xae, element(0xd7, [2]), element(0x83, [1]), element(0x86, text("V_VP8"))),
    element(
      0xae,
      element(0xd7, [1]),
      element(0x83, [2]),
      element(0x86, text("A_OPUS")),
      element(0x63a2, opusHead),
    ),
  );
  const filler = new Uint8Array(video).fill(0x55);
  const starts = clusters.map((packets) => (packets[0] ?? 0) * 20);
  const blocks = clusters.map((packets, c) => {
    const start = starts[c] ?? 0;
    const body = join(
      element(0xe7, u32(start)),
      ...(video ? [element(0xa3, [0x82, 0, 0, 0x80], filler)] : []),
      ...packets.map((n) =>
        element(0xa3, [0x81], u16(n * 20 - start + stray(n)), [0x80], [0xfc, n & 255]),
      ),
    );
    return join(idBytes(0x1f43b675), unknownSizes ? unknown : vint(body.length), body);
  });
  const cues = (offsets: readonly number[]): Uint8Array =>
    cued
      ? element(
          0x1c53bb6b,
          ...cued.map((c) =>
            element(
              0xbb,
              element(0xb3, u32(starts[c] ?? 0)),
              element(0xb7, element(0xf7, [2]), element(0xf1, u32(offsets[c] ?? 0))),
            ),
          ),
        )
      : new Uint8Array();
  let at = tracks.length + cues([]).length;
  const offsets = blocks.map((block) => {
    at += block.length;
    return at - block.length;
  });
  const segment = join(tracks, cues(offsets), ...blocks);
  return join(element(0x1a45dfa3), idBytes(0x18538067), unknown, segment);
}
const packetsFrom = (first: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => first + i);

function webmReader(bytes: Uint8Array, known = true) {
  const { classes } = fakeCodecs({ frames: 960 });
  const { source, reads } = memory(bytes, known);
  const reader = createWebCodecsReader({
    open: () => source,
    webCodecs: classes,
    createBuffer: planar,
  });
  const read = (start: number, end: number) =>
    reader.read({ ...stream, sampleRate: 48000, start, end }, never);
  return { reader, reads, read };
}

test("WebM clusters of unknown size and clusters no cue names are all read", async () => {
  const clusters = Array.from({ length: 6 }, (_, c) => packetsFrom(c * 50, 50));
  for (const layout of [
    { clusters, unknownSizes: true },
    { clusters, cued: [0] },
    { clusters, cued: [2, 4] },
    { clusters, unknownSizes: true, cued: [3] },
  ])
    for (const known of [true, false]) {
      const { reader, read } = webmReader(webm(layout), known);
      assert.equal((await reader.describe(stream)).frames, 288000);
      for (const [start, end] of [
        [0, 288000],
        [40000, 60000],
        [270000, 288000],
      ] as const)
        expectRamp(await read(start, end), start, 0);
    }
});

test("a long WebM recording opens and reads by searching for clusters, not reading them all", async () => {
  const clusters = Array.from({ length: 64 }, (_, c) => packetsFrom(c * 50, 50));
  for (const layout of [
    { clusters, unknownSizes: true, video: 200_000 },
    { clusters, cued: [0], video: 200_000 },
  ]) {
    const bytes = webm(layout);
    const { reader, reads, read } = webmReader(bytes);
    const total = () => reads.reduce((sum, range) => sum + range.end - range.start, 0);
    assert.equal((await reader.describe(stream)).frames, 64 * 48000);
    assert.ok(reads.length <= 6, `${reads.length} reads to open`);
    assert.ok(total() < bytes.byteLength / 10, `${total()} bytes to open`);
    reads.length = 0;
    expectRamp(await read(1_500_000, 1_548_000), 1_500_000, 0);
    assert.ok(total() < bytes.byteLength / 3, `${total()} bytes for a second`);
    const first = total();
    reads.length = 0;
    await read(1_500_000, 1_548_000);
    // What the search found is kept.
    assert.ok(reads.length === 1 && total() < first, `${reads.length} reads again`);
  }
});

test("WebM packets keep their timestamps: a late start and a gap are silent", async () => {
  // Audio starts at half a second and stops for a second within and between clusters.
  const clusters = [packetsFrom(25, 25), [...packetsFrom(50, 10), ...packetsFrom(110, 40)]];
  clusters.push(packetsFrom(200, 50));
  const sounds = (frame: number): boolean =>
    clusters.some((packets) => packets.includes(Math.floor(frame / 960)));
  for (const layout of [{ clusters }, { clusters, unknownSizes: true }]) {
    const { reader, read } = webmReader(webm(layout));
    assert.equal((await reader.describe(stream)).frames, 240000);
    for (const [start, end] of [
      [0, 240000],
      [50000, 110000],
      [150000, 200000],
    ] as const) {
      const left = (await read(start, end)).getChannelData(0);
      for (let i = 0; i < left.length; i++) {
        const frame = start + i;
        if (left[i] !== (sounds(frame) ? (frame % 4096) / 4096 : 0)) assert.fail(`frame ${frame}`);
      }
    }
  }
});

test("a recorder's straying timestamps leave no holes between WebM packets", async () => {
  const clusters = Array.from({ length: 4 }, (_, c) => packetsFrom(c * 50, 50));
  const bytes = webm({ clusters, unknownSizes: true, stray: (n) => (n % 50 ? (n * 7) % 5 : 0) });
  const { reader, read } = webmReader(bytes);
  assert.equal((await reader.describe(stream)).frames, 192000);
  expectRamp(await read(0, 192000), 0, 0);
});

test("a WebM file cut short fails instead of ending early", async () => {
  const bytes = fixtureFile("tone-opus.webm");
  await assert.rejects(
    describe(memory(bytes.subarray(0, bytes.byteLength - 1000)).source),
    ContainerError,
  );
  const clusters = Array.from({ length: 4 }, (_, c) => packetsFrom(c * 50, 50));
  const recording = webm({ clusters, unknownSizes: true });
  await assert.rejects(
    describe(memory(recording.subarray(0, recording.byteLength - 3)).source),
    ContainerError,
  );
});
